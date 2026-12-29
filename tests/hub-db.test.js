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

// v17: the main host and its backup PC both name the copy that arrived; only then it counts.
async function copySaved(rentalId, main, backup) {
  for (const uid of [main, backup]) {
    await db.call(uid, 'backup_received', { p_rental: rentalId, p_copy: `${'a'.repeat(64)}:1000` });
  }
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
  await assert.rejects(asClient('select public._expire_timers()'), /permission denied/);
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
    /at least 1 credit/,
  );
});

test('a backup PC costs 15% more (v17), earns 12.5% and takes over when the main host disappears', async () => {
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
  // v15: the +15% starts only when the backup host saved the copy
  await copySaved(r.rental_id, main, standbyOwner);

  // usage: 3600 core-seconds at 1 micro per core-hour is tiny, so use prices from the rental snapshot
  await db.query(`update rentals set prices = '{"cpu_core_h": 1000000, "ram_gb_h": 0, "disk_gb_day": 0, "net_gb": 0}' where id = $1`, [r.rental_id]);
  await rewind(r.rental_id, 3600);
  const beforeMain = await credits(main);
  const beforeStandby = await credits(standbyOwner);
  await db.call(main, 'report_usage', { p_rental: r.rental_id, p_device: mainDev, p_usage: { cpu_core_s: 3600 } });
  assert.equal((await credits(main)) - beforeMain, 0.5 * CREDIT);
  assert.equal((await credits(standbyOwner)) - beforeStandby, 0.125 * CREDIT);
  assert.equal(await credits(renter), 200 * CREDIT - 1.15 * CREDIT);
  const extraPct = async () => (await db.call(renter, 'device_sync', { p_device: renterDev })).rented[0].backup.extra_pct;
  assert.equal(await extraPct(), 15);

  // v17: a rental from before keeps the 25% it was rented with; its backup host earns the same as in a new one
  await db.query('update rentals set backup_extra = null where id = $1', [r.rental_id]);
  assert.equal(await extraPct(), 25);
  await rewind(r.rental_id, 3600);
  await db.call(main, 'report_usage', { p_rental: r.rental_id, p_device: mainDev, p_usage: { cpu_core_s: 3600 } });
  assert.deepEqual([await credits(main) - beforeMain, await credits(standbyOwner) - beforeStandby, await credits(renter)],
    [CREDIT, 0.25 * CREDIT, (200 - 1.15 - 1.25) * CREDIT]);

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
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 50 * CREDIT });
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

test('friend sharing: username pins one account; private offers, direct reservations, backups and activity stay private', async () => {
  const host = await user('friend-host');
  const friend = await user('friend-renter');
  const stranger = await user('friend-other');
  const linked = await user('friend-linked', { pc: 'friend-host' });
  const hd = await device(host, 'friends-host');
  const fd = await device(friend, 'friends-renter');
  const sd = await device(stranger, 'friends-stranger');
  const setName = (who, name) => db.call(who, 'set_public_name', { p_name: name });
  await setName(host, 'PrivateHost');
  await setName(friend, 'Friend_01');
  await setName(linked, 'Linked_01');
  const up = (extra) => db.call(host, 'upsert_offer', {
    p_device: hd, p_kind: 'minipc', p_cap: { cores: 3, ram_gb: 4, disk_gb: 8 }, p_active: false,
    p_prices: { cpu_core_h: CREDIT }, p_share_mode: 'friend', p_accept_cash_hours: true, ...extra,
  });
  for (const name of ['NotFound', 'PrivateHost', 'Linked_01', 'bad@name']) {
    await assert.rejects(up({ p_friend_name: name }), /FastCompute username/);
  }
  const choice = await up({ p_friend_name: ' fRiEnd_01 ' });
  assert.equal(choice.friend_name, 'Friend_01');
  await assert.rejects(up({ p_active: true, p_agreed_host: null }), /host rules/);
  const o = await up({ p_active: true });
  assert.equal(o.accept_cash_hours, false);
  assert.deepEqual(o.prices, { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  const listed = async (who) => (await db.call(who, 'list_offers', { p_kind: 'minipc', p_limit: 50 })).find((x) => x.offer_id === o.id);
  const start = (who, dev, more) => db.call(who, 'create_rental', {
    p_offer: o.id, p_renter_device: dev, p_spec: spec, p_backup: true, ...more,
  });
  await setName(friend, 'Renamed_01');
  await setName(stranger, 'Friend_01');
  await up({ p_active: true });
  const view = await listed(friend);
  assert.ok(view.free && view.friend_only && !('friend_id' in view) && !('friend_name' in view));
  assert.equal(await listed(stranger), undefined);
  await assert.rejects(start(stranger, sd), /not available/);
  await assert.rejects(start(friend, fd, { p_agreed_rules: null }), /rules/);
  await assert.rejects(start(friend, fd, { p_pay_with: 'cash_hours' }), /does not take Bonus hours/);
  await assert.rejects(up({ p_active: true, p_share_mode: null }), /private share/);
  await assert.rejects(up({ p_active: true, p_friend_name: 'Friend_01' }), /Stop sharing/);
  const lease = await start(friend, fd);
  const row = await rental(lease.rental_id);
  assert.ok(row.friend_only && !row.backup && !row.standby_device);
  const activity = (who) => db.call(who, 'market_activity', { p_limit: 100 });
  assert.ok((await activity(friend)).renting.some((x) => x.rental_id === lease.rental_id));
  assert.ok(!(await activity(stranger)).renting.some((x) => x.host_name === 'PrivateHost'));
  await db.call(friend, 'end_rental', { p_rental: lease.rental_id });
  assert.ok(!(await activity(stranger)).history.some((x) => x.host_name === 'PrivateHost'));
  assert.equal((await up({ p_share_mode: null })).active, false, 'an older host may turn it off');
  await db.query('update offers set friend_id = null where id = $1', [o.id]);
  await assert.rejects(up({ p_active: true }), /FastCompute username/, 'removed recipient never makes a private share public');
});

test('free sharing: zero-wallet PC, GPU and storage meter use, renew for zero and earn no rewards', async () => {
  const host = await user('free-host', { fresh: true });
  const renter = await user('free-renter', { fresh: true });
  const hd = await device(host, 'free-host');
  const rd = await device(renter, 'free-renter');
  // Old enough to earn trust on a paid lease, but neither has any days of real use yet.
  await db.query(`update profiles set created_at = now() - interval '8 days', use_days = 0, last_use_day = null where id in ($1, $2)`, [host, renter]);
  await db.query('update profiles set credits_micro = 0, wallet_limit_micro = 1000000, wallet_left_micro = 0 where id = $1', [renter]);
  const up = (kind, cap, mode = 'free') => db.call(host, 'upsert_offer', {
    p_device: hd, p_kind: kind, p_cap: cap, p_active: true, p_share_mode: mode, p_accept_cash_hours: true,
    p_prices: { cpu_core_h: CREDIT, gpu_min: CREDIT, gb: CREDIT },
  });
  const rent = (o, p_spec) => db.call(renter, 'create_rental', { p_offer: o.id, p_spec, p_renter_device: rd });
  const pc = await up('minipc', spec);
  const gpu = await up('gpu', { slots: 1 });
  const disk = await up('storage', { gb: 10 });
  for (const o of [pc, gpu, disk]) {
    const view = (await db.call(renter, 'list_offers', { p_kind: o.kind, p_limit: 50 })).find((x) => x.offer_id === o.id);
    assert.ok(view.free && !view.friend_only && !view.accept_cash_hours);
    assert.ok(Object.values(view.prices).every((v) => v === 0));
  }
  const a = (await rent(pc, spec)).rental_id;
  const b = (await rent(gpu, {})).rental_id;
  const [c] = await db.call(renter, 'create_storage_rentals', {
    p_renter_device: rd, p_copies: [{ offer_id: disk.id, gb: 2, cost_micro: 0 }], p_agreed_rules: '1', p_pc: a,
  });
  await db.call(renter, 'report_gpu_use', { p_rental: b, p_gpu_s: 30 });
  await db.query(`update rentals set storage_period_at = now() - interval '31 days' where id = $1`, [c]);
  for (const [id, key, measured] of [[a, 'cpu_core_s', 480], [b, 'gpu_s', 30], [c, 'stored_gb_s', 1200]]) {
    await rewind(id, 750);
    await db.query(`update rentals set started_at = now() - interval '13 minutes' where id = $1`, [id]);
    const report = await db.call(host, 'report_usage', { p_device: hd, p_rental: id, p_usage: { [key]: measured } });
    assert.deepEqual([report.earned_micro, report.state], [0, 'active']);
    const usage = (await db.query('select usage, cost_micro from usage_reports where rental_id = $1', [id])).rows[0];
    assert.deepEqual([usage.usage[key], Number(usage.cost_micro)], [measured, 0]);
    const lease = await rental(id);
    assert.equal(Number(lease.charged_micro), 0);
    if (id === c) {
      assert.ok(Date.now() - new Date(lease.storage_period_at) < 2 * 86400000, 'free period renewed');
      assert.equal(lease.storage_warned_at, null);
    }
    await db.call(renter, 'end_rental', { p_rental: id });
    assert.equal((await db.query('select 1 from ledger where rental_id = $1', [id])).rows.length, 0);
    assert.equal((await db.query('select 1 from trust_events where rental_id = $1', [id])).rows.length, 0);
  }
  assert.deepEqual([await credits(renter), await credits(host)], [0, 200 * CREDIT]);
  for (const account of [host, renter]) {
    const p = await profile(account);
    assert.deepEqual([p.use_days, Number(p.held_micro), Number(p.cash_hours_milli), Number(p.cash_progress_micro)], [0, 0, 0, 0]);
  }
  const paid = await up('gpu', { slots: 1 }, 'paid');
  await assert.rejects(rent(paid, {}), /Wallet limit reached/);
  await db.query('update profiles set wallet_limit_micro = null, wallet_left_micro = null where id = $1', [renter]);
  await assert.rejects(rent(paid, {}), /credit/i);

  // A paid card exhausting the Wallet must not stop an independent free PC.
  await db.query('update profiles set credits_micro = $2, wallet_limit_micro = $2, wallet_left_micro = $2 where id = $1', [renter, CREDIT]);
  const freePc = await rent(pc, spec);
  const paidCard = await rent(paid, {});
  await db.call(renter, 'report_gpu_use', { p_rental: paidCard.rental_id, p_gpu_s: 60 });
  await rewind(paidCard.rental_id, 60);
  await db.call(host, 'report_usage', { p_device: hd, p_rental: paidCard.rental_id, p_usage: { gpu_s: 60 } });
  assert.equal((await rental(paidCard.rental_id)).end_reason, 'wallet_limit');
  assert.equal((await rental(freePc.rental_id)).state, 'starting');
  await assert.rejects(db.call(renter, 'create_storage_rentals', {
    p_renter_device: rd, p_copies: Array(8).fill({ offer_id: disk.id, gb: 1, cost_micro: 0 }), p_agreed_rules: '1',
  }), /at most 8 rentals/, 'free storage is not prepaid, so it counts towards the reservation limit');
  assert.deepEqual(await offerUsed(disk.id), { gb: 0 }, 'the entire oversized batch rolled back');
  await db.call(renter, 'end_rental', { p_rental: freePc.rental_id });
});

test('free checkout: mixed storage copies charge only the paid copy and cannot spend a paid GPU’s last credit', async () => {
  const host = await user('mixed-host');
  const second = await user('mixed-storage');
  const renter = await user('mixed-renter');
  const hd = await device(host, 'mixed-host');
  const sd = await device(second, 'mixed-storage');
  const rd = await device(renter, 'mixed-renter');
  const free = (kind, cap) => db.call(host, 'upsert_offer', {
    p_device: hd, p_kind: kind, p_active: true, p_cap: cap, p_share_mode: 'free',
  });
  const pc = await free('minipc', spec);
  const disk = await free('storage', { gb: 3 });
  const paid = (kind, cap) => db.call(second, 'upsert_offer', {
    p_device: sd, p_kind: kind, p_active: true, p_cap: cap, p_prices: { gb: CREDIT, gpu_min: CREDIT },
  });
  const otherDisk = await paid('storage', { gb: 3 });
  const card = await paid('gpu', { slots: 1 });
  await db.query('update profiles set credits_micro = $2, wallet_limit_micro = $2, wallet_left_micro = $2 where id = $1', [renter, CREDIT]);
  const main = await db.call(renter, 'create_rental', { p_offer: pc.id, p_spec: spec, p_renter_device: rd });
  const gpu = await db.call(renter, 'create_rental', {
    p_offer: card.id, p_spec: {}, p_renter_device: rd, p_stop_with_pc: main.rental_id,
  });
  const buy = () => db.call(renter, 'create_storage_rentals', {
    p_renter_device: rd, p_pc: main.rental_id, p_agreed_rules: '1',
    p_copies: [{ offer_id: otherDisk.id, gb: 1, cost_micro: CREDIT }, { offer_id: disk.id, gb: 1, cost_micro: 0 }],
  });
  await assert.rejects(buy(), /Wallet limit left over/);
  assert.equal((await rental(gpu.rental_id)).state, 'starting');
  assert.equal(await credits(renter), CREDIT);
  await db.call(renter, 'end_rental', { p_rental: gpu.rental_id });
  const [a, b] = await buy();
  assert.equal(await credits(renter), 0);
  assert.equal((await rental(main.rental_id)).state, 'starting');
  assert.equal(Number((await rental(a)).charged_micro), CREDIT);
  assert.equal(Number((await rental(b)).charged_micro), 0);
  for (const id of [a, b, main.rental_id]) await db.call(renter, 'end_rental', { p_rental: id });
});

test('offer prices: usage-day, DDR4 and GPU limits apply to publishing and new reservations, not running leases', async (t) => {
  await allowPreviousApp(t);
  const host = await user('limits-host', { fresh: true });
  const hd = await device(host, 'limits-host');
  const renter = await user('limits-renter');
  const rd = await device(renter, 'limits-renter');
  const info = (ram_type, gpu_name) => db.call(host, 'device_sync', { p_device: hd, p_info: { ram_type, gpu_name } });
  const cpu = (core, ram) => share(host, hd, undefined, { cpu_core_h: core, ram_gb_h: ram });
  const card = (gpu_min, extra, headers) => db.call(host, 'upsert_offer', {
    p_device: hd, p_kind: 'gpu', p_active: true, p_cap: { slots: 1, ...extra }, p_prices: { gpu_min },
  }, headers);
  const budget = Math.floor(250 * CREDIT / 60);
  const premium = Math.floor(500 * CREDIT / 60);
  await info('DDR4', 'NVIDIA GeForce RTX 4060');
  await db.query('update profiles set use_days = 6 where id = $1', [host]);
  assert.equal((await cpu(20 * CREDIT, 50 * CREDIT)).prices.cpu_core_h, 20 * CREDIT);
  await assert.rejects(cpu(20 * CREDIT + 1, 50 * CREDIT), /20 credits/);
  await assert.rejects(cpu(20 * CREDIT, 50 * CREDIT + 1), /50 credits/);
  assert.equal((await card(budget)).prices.gpu_min, budget);
  await assert.rejects(card(budget + 1, { gpu_name: 'NVIDIA RTX 4090' }), /250 credits per GPU-hour/);
  await db.query('update profiles set use_days = 7 where id = $1', [host]);
  await info('DDR5', 'NVIDIA GeForce RTX 4090');
  const pc = await cpu(50 * CREDIT, 100 * CREDIT);
  const running = await db.call(renter, 'create_rental', { p_offer: pc.id, p_renter_device: rd, p_spec: spec });
  await assert.rejects(cpu(50 * CREDIT + 1, 100 * CREDIT), /50 credits/);
  const gpu = await card(premium);
  assert.equal(gpu.prices.gpu_min, premium);
  await assert.rejects(card(premium + 1), /500 credits per GPU-hour/);
  await assert.rejects(card(premium, { gpu_unit: 'a1111111111111111', gpu_name: 'AMD Radeon RX 7900' }), /250 credits per GPU-hour/);
  await info('DDR4', 'AMD Radeon RX 7900');
  for (const o of [pc, gpu]) {
    const list = await db.call(renter, 'list_offers', { p_kind: o.kind, p_limit: 50 });
    assert.ok(!list.some((x) => x.offer_id === o.id), 'stale hardware quote hidden');
    await assert.rejects(db.call(renter, 'create_rental', { p_offer: o.id, p_renter_device: rd, p_spec: spec }), /not available/);
  }
  assert.equal((await card(premium, {}, { 'x-fastcompute-version': '0.0.2.1' })).prices.gpu_min, budget, 'old app clamped');
  await cpu(50 * CREDIT, 50 * CREDIT);
  assert.equal((await rental(running.rental_id)).prices.ram_gb_h, 100 * CREDIT);
  await db.call(renter, 'end_rental', { p_rental: running.rental_id });
});

test('sharing engine: choose a friend while off, publish with consent, preserve rates and isolate free storage quotes', async () => {
  const { Engine } = require('../engine/engine');
  const { Cart } = require('../engine/cart');
  const { deepMerge } = require('../engine/profile');
  const { GPU_PCS } = require('../engine/roles/common');
  const { hostVersion, rulesVersion } = require('../engine/legal').load();
  const host = await user('ui-host');
  const friend = await user('ui-friend');
  const other = await user('ui-other');
  const hd = await device(host, 'ui-host-pc');
  const od = await device(other, 'ui-other-pc');
  await db.call(friend, 'set_public_name', { p_name: 'Blue_Sky' });
  await db.call(other, 'upsert_offer', { p_device: od, p_kind: 'storage', p_active: true, p_cap: { gb: 30 }, p_prices: { gb: CREDIT } });
  // Exercise the real engine and RPCs without starting services, touching a profile or using any hardware.
  const hubInfo = await db.call(null, 'hub_info');
  const engine = (id, deviceId) => Object.assign(Object.create(Engine.prototype), {
    identity: { deviceId }, user: { id, use_days: 6 }, config: { transport: 'tcp' }, hubInfo, gpuPcRules: GPU_PCS,
    machine: { cores: 8, ramGb: 16, diskFreeGb: 100, accel: 'whpx', ramType: 'DDR4', gpuName: 'NVIDIA RTX 4090', gpuSupported: true },
    hub: { mode: 'local', ready: true, rpc: (fn, args) => db.call(id, fn, args) }, sync: { offers: [] },
    profile: {
      settings: { sharing: {
        minipc: { enabled: false, cores: 2, ramGb: 4, diskGb: 10, slots: 1, prices: { cpuCoreHour: 1, ramGbHour: 2, diskGbDay: 1 } },
        storage: { enabled: false, gb: 10, prices: { storageGb: 3 } },
        gpu: { enabled: false, prices: { gpuMinute: 0.2 }, acceptCashHours: true },
      } },
      updateSettings(p) { this.settings = deepMerge(this.settings, p); },
    },
    hostRole: { ready: () => true, graphicsBusy: () => false, desktops: {}, ensureRunning() {}, releaseAll() {},
      summary: () => ({}), hostingState: () => [] },
    cart: { state: () => ({}), waitingRentals: () => [] }, publishedOffers: new Set(),
    creatingPCs: 0, legalState: () => ({}), toast() {}, log() {}, emitState() {}, syncNow() {},
  });
  const e = engine(host, hd);
  const f = engine(friend, await device(friend, 'ui-friend-pc'));
  const o = engine(other, od);
  await db.call(host, 'device_sync', { p_device: hd, p_info: e.deviceInfo() });
  const update = (kind, args) => e.updateSharing({ kind, ...args });
  const selected = await update('storage', { shareMode: 'friend', friendName: 'blue_sky' });
  assert.equal(selected.storage.friendName, 'Blue_Sky');
  assert.ok(!JSON.stringify(e.profile.settings).toLowerCase().includes('blue_sky'));
  await assert.rejects(update('storage', { enabled: true }), /host rules/);
  await update('storage', { enabled: true, agreeHost: hostVersion });
  await assert.rejects(update('storage', { shareMode: 'free' }), /Stop sharing/);
  await e.publishOffers();
  const [privateDisk] = await f.marketList({ kind: 'storage' });
  assert.ok(privateDisk.free && privateDisk.friendOnly);
  assert.ok(!(await o.marketList({ kind: 'storage' })).some((x) => x.offerId === privateDisk.offerId));
  const quote = await f.quoteStorage({ gb: 2, offerId: privateDisk.offerId });
  assert.deepEqual([quote.copies.length, quote.total], [1, 0], 'no automatic second copy with a different host');
  await assert.rejects(o.quoteStorage({ gb: 2, offerId: privateDisk.offerId }), /not available|No one/);
  await assert.rejects(db.call(other, 'create_storage_rentals', {
    p_renter_device: od, p_copies: [{ offer_id: privateDisk.offerId, gb: 2, cost_micro: 0 }], p_agreed_rules: '1',
  }), /not available/);
  await db.query('update profiles set credits_micro = 0, wallet_limit_micro = 1000000, wallet_left_micro = 0 where id = $1', [friend]);
  f.cart = Object.assign(new Cart(f), {
    userId: friend, saved: { items: [], computers: {}, waiting: [] }, save() { this.revision++; },
  });
  for (const kind of ['minipc', 'gpu']) {
    await update(kind, { enabled: true, agreeHost: hostVersion, shareMode: 'friend', friendName: 'Blue_Sky' });
    const [offer] = await f.marketList({ kind, limit: 1 });
    assert.ok(offer.friendOnly && offer.free);
    await f.cart.add({ kind: kind === 'minipc' ? 'pc' : kind, offerId: offer.offerId });
  }
  await f.cart.add({ kind: 'storage', offerId: privateDisk.offerId, gb: 2, copies: quote.copies });
  const cart = f.cart.state();
  assert.ok(cart.items.every((x) => x.free && x.friendOnly));
  const computer = await f.cart.assemble({ revision: cart.revision, graphics: 'jobs', agreeRules: rulesVersion });
  assert.equal(computer.rentalIds.length, 3);
  for (const id of computer.rentalIds) {
    const row = await rental(id);
    assert.ok(row.friend_only && !row.backup && !Number(row.charged_micro));
    await db.call(friend, 'end_rental', { p_rental: id });
  }
  const saved = await f.cart.add(cart.items.find((it) => it.kind === 'pc'));
  for (const kind of ['minipc', 'gpu']) {
    await update(kind, { enabled: false });
    await update(kind, { enabled: true, agreeHost: hostVersion, shareMode: 'free' });
    const item = cart.items.find((it) => it.kind === (kind === 'minipc' ? 'pc' : 'gpu'));
    const stale = { ...item, agreeRules: rulesVersion, expectedFriendOnly: true };
    await assert.rejects(kind === 'gpu' ? f.rentGpu(stale) : f.rentMiniPC(stale), /no longer private/);
    if (kind === 'minipc') {
      await assert.rejects(f.cart.assemble({ revision: saved.revision, agreeRules: rulesVersion }), /sharing option changed/);
      const refreshed = await f.cart.update({ id: saved.items[0].id });
      assert.ok(refreshed.items[0].free && !refreshed.items[0].friendOnly);
      await update(kind, { enabled: false });
      await update(kind, { enabled: true, agreeHost: hostVersion, shareMode: 'paid' });
      await assert.rejects(f.cart.assemble({ revision: refreshed.revision, agreeRules: rulesVersion }), /price changed/);
    }
    await update(kind, { enabled: false });
  }
  await update('storage', { enabled: false });
  await update('storage', { enabled: true, agreeHost: hostVersion, shareMode: 'free' });
  const disk = async () => (await o.marketList({ kind: 'storage', limit: 50 })).find((x) => x.offerId === privateDisk.offerId);
  const publicDisk = await disk();
  assert.ok(publicDisk.free && !publicDisk.friendOnly);
  await assert.rejects(f.rentStorage({ copies: quote.copies, agreeRules: rulesVersion }), /no longer private/);
  assert.equal((await f.quoteStorage({ gb: 2, offerId: publicDisk.offerId })).total, 0, 'a free selection adds no paid copy');
  await update('storage', { enabled: false });
  await update('storage', { enabled: true, agreeHost: hostVersion, shareMode: 'paid' });
  assert.equal((await disk()).prices.storageGb, 3);
  await assert.rejects(update('minipc', { prices: { cpuCoreHour: 20.01 } }), /20 credits/);
  await assert.rejects(update('minipc', { prices: { ramGbHour: 50.01 } }), /50 credits/);
  await assert.rejects(update('gpu', { prices: { gpuMinute: 500.01 / 60 } }), /500 credits per GPU-hour/);
  await update('gpu', { enabled: true, shareMode: 'paid', agreeHost: hostVersion, prices: { gpuMinute: 500 / 60 } });
  const listed = (await f.marketList({ kind: 'gpu', limit: 50 })).find((x) => x.gpuName === e.machine.gpuName);
  assert.equal(listed.prices.gpuMinute, 8.333333);
  e.hubInfo = { hub: 16 };
  await assert.rejects(update('minipc', { shareMode: 'friend', friendName: 'Blue_Sky' }), /newer hub/);
});

test('credits: hosts keep half of what renters pay, and every 500 credits earned gives 1 Cash hour', async () => {
  const host = await user('one-host');
  const hostDev = await device(host, 'pc-one-host');
  const offer = await share(host, hostDev, { cores: 10, ram_gb: 10, disk_gb: 50 }, { cpu_core_h: 50 * CREDIT, ram_gb_h: 90 * CREDIT, disk_gb_day: 0 });
  assert.deepEqual(Object.keys(offer).sort(), ['accept_cash_hours', 'active', 'cap', 'id', 'internet', 'kind', 'prices', 'share_as', 'slots', 'used']);
  assert.equal(offer.accept_cash_hours, false, 'Cash hours are off unless the host turns them on');
  const renter = await user('one-renter');
  const renterDev = await device(renter, 'pc-one-renter');
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 5000 * CREDIT]);

  const listed = (await db.call(renter, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 })).find((o) => o.offer_id === offer.id);
  assert.equal(listed.prices.cpu_core_h, 50 * CREDIT);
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
  // an hour of 10 cores (500 credits) and 10 GB of RAM (900 credits)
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
  assert.equal(left - after, 16, `31 minutes in all = 516 thousandths of an hour, 500 are paid (charged ${left - after})`);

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
      ['_fee/0', '_pay/4', 'answer_rental_request/2', 'create_rental/13', 'upsert_offer/14']);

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
  await copySaved(r.rental_id, host, mover);
  assert.deepEqual(await offerUsed(moverOffer.id), spec, 'that PC keeps room for it');
  const { rows: [o] } = await db.query('select active from offers where id = $1', [offer.id]);
  assert.equal(o.active, false, 'the share takes no new renters');
  const rs = await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.ok(rs.inbox.some((i) => i.kind === 'host_leaving' && i.payload.moving === true), 'the renter is told');
  assert.ok(rs.renting.find((x) => x.rental_id === r.rental_id).quit_at, 'and sees when');
  const hs = await db.call(host, 'device_sync', { p_device: hostDev });
  assert.ok(hs.hosting.find((x) => x.rental_id === r.rental_id).quit_at);
  assert.ok((await db.call(host, 'account_overview')).hosting.find((x) => x.rental_id === r.rental_id).quit_at);

  // A PC that only holds room for a move is not a paid backup: no +15%, but it earns backup Bonus hours.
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
  await copySaved(r.rental_id, host, sb);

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
  assert.ok(Number((await credits(sb))) > 200 * CREDIT, 'a paid backup still earns credits too');

  // Being the backup for two rentals at once counts the real time only once.
  const r2 = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  assert.equal((await rental(r2.rental_id)).standby_device, sbDev);
  await copySaved(r2.rental_id, host, sb);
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

  // A free rental (price 0) has no backup PC, whatever the app asks for. Once its host says it leaves, the next PC gets
  // ready and earns nothing for it, so friends can't make Bonus hours out of nothing.
  await db.call(sb, 'device_sync', { p_device: sbDev });
  const freeHost = await user('bonus-free-host');
  const freeDev = await device(freeHost, 'pc-bonus-free');
  const freeOffer = await share(freeHost, freeDev, { cores: 4, ram_gb: 8, disk_gb: 50 },
    { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  const freeBackup = await user('bonus-free-backup');
  const freeBackupDev = await device(freeBackup, 'pc-bonus-free-backup');
  await share(freeBackup, freeBackupDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, freeOffer.prices);
  const f = await db.call(renter, 'create_rental', { p_offer: freeOffer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  assert.deepEqual([(await rental(f.rental_id)).backup, (await rental(f.rental_id)).standby_device], [false, null]);
  await db.call(freeHost, 'host_give_notice', { p_rental: f.rental_id, p_minutes: 60 });
  assert.equal((await rental(f.rental_id)).standby_device, freeBackupDev, 'a free PC cannot consume a paid backup');
  await copySaved(f.rental_id, freeHost, freeBackup);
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

test('Sharing earnings: seven UTC days, including holds but not reversals, ads or another account', async () => {
  const uid = await user('week-host');
  const other = await user('week-neighbour');
  await db.query(`insert into ledger (user_id, reason, delta_micro, currency, hold_state, created_at) values
    ($1, 'earn', 1000001, 'platform', 'released', date_trunc('day', now(), 'UTC') - interval '144 hours'),
    ($1, 'earn', 999, 'platform', null, date_trunc('day', now(), 'UTC') - interval '144 hours 1 second'),
    ($1, 'earn_backup', 30, 'platform', 'held', now()),
    ($1, 'earn', 5, 'platform', 'taken_back', now()),
    ($1, 'earn', 1000, 'cash_hours', null, now()),
    ($1, 'ad_reward', 50000000, 'platform', null, now()),
    ($2, 'earn', 800, 'platform', null, now())`, [uid, other]);
  await db.query(`insert into ledger (user_id, reason, delta_micro)
    select $1, 'earn', 1 from generate_series(1, 40)`, [uid]);
  const week = await db.call(uid, 'sharing_earnings');
  assert.deepEqual(week.map((d) => d.earned_micro), [1000001, 0, 0, 0, 0, 0, 70]);
  assert.equal(Date.parse(week[6].day) - Date.parse(week[0].day), 6 * 86400000);
  assert.equal((await db.call(uid, 'ensure_profile')).earned_today_micro, 70);
  assert.deepEqual((await db.call(other, 'sharing_earnings')).map((d) => d.earned_micro), [0, 0, 0, 0, 0, 0, 800]);
});

// ---------------------------------------------------------------------------- v16: credit limits

const limits = (uid, action, amount, warning = 50) => db.call(uid, 'set_credit_limits', {
  p_action: action, p_limit_micro: amount == null ? null : amount * CREDIT, p_warning_micro: warning * CREDIT,
});

test('Wallet: warning only by default; the first of two limits stops even old clients, not Bonus hours', async (t) => {
  await allowPreviousApp(t);
  const host = await user('wallet-host');
  const h = await device(host, 'wallet-host');
  const offer = await db.call(host, 'upsert_offer', {
    p_device: h, p_kind: 'minipc', p_active: true, p_cap: { cores: 8, ram_gb: 8, disk_gb: 40 },
    p_prices: { cpu_core_h: 12 * CREDIT }, p_accept_cash_hours: true,
  });
  const uid = await user('wallet-renter');
  const dev = await device(uid, 'wallet-dev');
  const other = await device(uid, 'wallet-other');
  const rent = (d, extra, version) => db.call(uid, 'create_rental', {
    p_offer: offer.id, p_renter_device: d, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, ...extra,
  }, version && { 'x-fastcompute-version': version });
  const report = (r, seconds) => db.call(host, 'report_usage', {
    p_device: h, p_rental: r.rental_id, p_usage: { cpu_core_s: seconds, run_s: seconds },
  });
  const start = await db.call(uid, 'ensure_profile');
  assert.deepEqual([start.warning_micro, start.wallet_limit_micro, start.wallet_left_micro], [50 * CREDIT, null, null]);
  await assert.rejects(limits(uid, 'start', 0), /Wallet limit/);
  await assert.rejects(limits(uid, 'start', null), /Wallet limit/);
  await assert.rejects(limits(uid, 'remove', 2), /Wallet limit/);
  await assert.rejects(limits(uid, 'keep', null, 1.3), /warning/);
  await assert.rejects(rent(dev, { p_computer_limit_micro: -1 }), /computer limit/);
  await assert.rejects(rent(dev, {}, '0.0.2.0'), /can't rent or share/);
  const pc = await rent(dev, { p_computer_limit_micro: 20 * CREDIT });
  const old = await rent(other, {}, '0.0.2.1');
  await db.query('update profiles set cash_hours_milli = 3000 where id = $1', [uid]);
  await assert.rejects(rent(dev, { p_pay_with: 'cash_hours', p_computer_limit_micro: CREDIT }), /computer limit/);
  const bonus = await rent(dev, { p_pay_with: 'cash_hours' });
  await db.call(host, 'answer_rental_request', { p_rental: bonus.rental_id, p_accept: true });
  for (const r of [old, pc, bonus]) await rewind(r.rental_id, 3600);
  await report(old, 900); // 3 credits before the budget started
  assert.equal((await limits(uid, 'start', 5)).wallet_left_micro, 5 * CREDIT);
  await report(pc, 900);
  const kept = await limits(uid, 'keep', null, 60);
  assert.deepEqual([kept.warning_micro, kept.wallet_left_micro], [60 * CREDIT, 2 * CREDIT]);
  await rewind(pc.rental_id, 3600);
  await rewind(old.rental_id, 3600);
  const before = await credits(host);
  await Promise.all([report(pc, 3600), report(old, 3600)]);
  assert.equal(await credits(uid), 192 * CREDIT);
  assert.equal(await credits(host) - before, CREDIT, 'host gets its share of the capped payment only');
  assert.equal((await db.call(uid, 'account_overview')).profile.wallet_left_micro, 0);
  for (const r of [pc, old]) assert.equal((await rental(r.rental_id)).end_reason, 'wallet_limit');
  await assert.rejects(rent(other, {}, '0.0.2.1'), /Wallet limit reached/);
  assert.equal((await report(bonus, 3600)).state, 'active');
  assert.equal(Number((await rental(bonus.rental_id)).hours_used_milli), 1000);
  assert.equal((await limits(uid, 'start', 5)).wallet_left_micro, 5 * CREDIT);
  await report(old, 1800);
  await report(pc, 1800);
  assert.equal(await credits(uid), 192 * CREDIT, 'no late settlement into a new budget');
  assert.equal((await limits(uid, 'remove')).wallet_left_micro, null);
  assert.equal((await rent(dev)).state, 'starting');
});

test('One computer shares its limit with exactly its own cards, including parallel charges', async () => {
  const host = await user('pc-limit-host');
  const h = await device(host, 'pc-limit-host');
  const pc = await share(host, h, undefined, { cpu_core_h: 4 * CREDIT });
  const gpu = await db.call(host, 'upsert_offer', {
    p_device: h, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 3 * CREDIT },
  });
  const uid = await user('pc-limit-user');
  const dev = await device(uid, 'pc-limit-dev');
  const startPc = (amount) => db.call(uid, 'create_rental', {
    p_offer: pc.id, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false,
    p_computer_limit_micro: amount,
  });
  const card = (parent, owner = uid, deviceId = dev) => db.call(owner, 'create_rental', {
    p_offer: gpu.id, p_renter_device: deviceId, p_spec: {}, p_backup: false, p_budget_pc: parent.rental_id,
  });
  await limits(uid, 'start', 6);
  const first = await startPc(3 * CREDIT);
  const second = await startPc(null);
  const stranger = await user('pc-limit-stranger');
  await assert.rejects(card(first, stranger, await device(stranger, 'stranger')), /your running computer/);
  await assert.rejects(card(first, uid, await device(uid, 'other')), /your running computer/);
  await assert.rejects(card(second), /your running computer/);
  const a = await card(first);
  const b = await card(first);
  assert.equal(a.budget_pc, first.rental_id);
  await assert.rejects(card(a), /your running computer/);
  const hosting = (await db.call(host, 'device_sync', { p_device: h })).hosting;
  assert.ok(hosting.every((x) => !('computer_limit_micro' in x) && !('budget_pc' in x)));
  for (const r of [first, a, b]) await rewind(r.rental_id, 3600);
  for (const r of [a, b]) await db.call(uid, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 40 });
  await db.call(host, 'report_usage', { p_device: h, p_rental: first.rental_id, p_usage: { cpu_core_s: 900 } });
  assert.equal(Number((await rental(first.rental_id)).computer_left_micro), 2 * CREDIT);
  await Promise.all([a, b].map((r) => db.call(host, 'report_usage', {
    p_device: h, p_rental: r.rental_id, p_usage: { gpu_s: 40 },
  })));
  const mine = await db.call(uid, 'device_sync', { p_device: dev });
  const group = mine.renting.filter((x) => x.rental_id !== second.rental_id);
  assert.equal(group.length, 3);
  assert.ok(group.every((x) => x.end_reason === 'computer_limit'));
  assert.equal(group.reduce((n, x) => n + x.charged_micro, 0), 3 * CREDIT);
  assert.equal(mine.profile.wallet_left_micro, 3 * CREDIT);
  assert.equal((await rental(second.rental_id)).state, 'starting');
  assert.equal((await offerUsed(gpu.id)).slots, 0);
  await assert.rejects(card(first), /your running computer/);
});

test('PC timer: only the renting account and device can edit a new whole PC, before it is due', async (t) => {
  await allowPreviousApp(t);
  const host = await user('timer-host');
  const h = await device(host, 'timer-host');
  const pc = await share(host, h);
  const uid = await user('timer-renter');
  const dev = await device(uid, 'timer-pc');
  const other = await device(uid, 'timer-second-pc');
  const rent = (version) => db.call(uid, 'create_rental', {
    p_offer: pc.id, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false,
  }, version && { 'x-fastcompute-version': version });
  const current = await rent();
  const old = await rent('0.0.2.1');
  const timer = (when, who = uid, deviceId = dev, id = current.rental_id) => db.call(who, 'set_rental_timer', {
    p_device: deviceId, p_rental: id, p_stop_at: when,
  });
  const start = new Date(Date.now() + 3600000).toISOString();
  const changed = new Date(Date.now() + 7200000).toISOString();
  assert.equal(current.timer_available, true);
  assert.equal(old.timer_available, false);
  await assert.rejects(timer(start, uid, dev, old.rental_id), /running PC/);
  await assert.rejects(timer(start, host), /running PC/);
  await assert.rejects(timer(start, uid, other), /running PC/);
  await assert.rejects(timer('infinity'), /future stop time/);
  await assert.rejects(timer('2001-01-01T00:00:00Z'), /future stop time/);
  assert.equal(Date.parse((await timer(start)).stop_at), Date.parse(start));
  await timer(changed);
  const mine = await db.call(uid, 'device_sync', { p_device: dev });
  assert.equal(Date.parse(mine.renting.find((x) => x.rental_id === current.rental_id).stop_at), Date.parse(changed));
  const theirs = await db.call(host, 'device_sync', { p_device: h });
  assert.ok(theirs.hosting.every((x) => !('stop_at' in x) && !('stop_with_pc' in x)));
  assert.equal((await timer(null)).stop_at, null);
  assert.equal((await rental(current.rental_id)).stop_at, null);
  await timer(start);
  await db.query("update rentals set stop_at = now() - interval '2 seconds' where id = $1", [current.rental_id]);
  await assert.rejects(timer(null), /already have ended/);
  await assert.rejects(timer(changed), /already have ended/);
  await db.call(host, 'device_sync', { p_device: h });
  assert.equal((await rental(current.rental_id)).end_reason, 'stop_timer');
  assert.equal((await rental(old.rental_id)).state, 'starting');
  await assert.rejects(timer(start), /running PC/);
});

test('PC timer: a late part report stops only the right group, prevents renewal and caps the last bill once', async () => {
  const host = await user('due-host');
  const h = await device(host, 'due-host');
  const pc = await share(host, h, undefined, { cpu_core_h: 36 * CREDIT });
  const gpu = await db.call(host, 'upsert_offer', { p_device: h, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: {} });
  const store = await db.call(host, 'upsert_offer', { p_device: h, p_kind: 'storage', p_active: true, p_cap: { gb: 20 }, p_prices: { gb: CREDIT } });
  const uid = await user('due-renter');
  const dev = await device(uid, 'due-renter');
  const rent = (offer, spec, extra = {}) => db.call(uid, 'create_rental', {
    p_offer: offer.id, p_spec: spec, p_backup: false, p_renter_device: dev, ...extra,
  });
  const { rental_id: id } = await rent(pc, { cores: 1, ram_gb: 1, disk_gb: 1 }, { p_computer_limit_micro: 10 * CREDIT });
  const { rental_id: card } = await rent(gpu, {}, { p_budget_pc: id });
  const { rental_id: alone } = await rent(gpu, {});
  const buy = (keep) => db.call(uid, 'create_storage_rentals', {
    p_pc: id, p_keep_files: keep, p_renter_device: dev, p_agreed_rules: '1',
    p_copies: [{ offer_id: store.id, gb: 1, cost_micro: CREDIT }],
  });
  const [copy] = await buy(false);
  const [kept] = await buy(true);
  const timer = (rentalId) => db.call(uid, 'set_rental_timer', {
    p_device: dev, p_rental: rentalId, p_stop_at: new Date(Date.now() + 3600000).toISOString(),
  });
  await assert.rejects(timer(copy), /running PC/);
  await assert.rejects(timer(card), /running PC/);
  await timer(id);
  await db.query(`update rentals set stop_at = now() - interval '30 seconds', ready_at = now() - interval '90 seconds',
    last_report = now() - interval '90 seconds' where id = $1`, [id]);
  await db.query(`update rentals set storage_period_at = now() - interval '31 days' where id = $1`, [copy]);
  await assert.rejects(buy(false), /no longer available/);
  await assert.rejects(rent(gpu, {}, { p_budget_pc: id }), /running computer/);
  const report = (rid, usage) => db.call(host, 'report_usage', { p_device: h, p_rental: rid, p_usage: usage });
  assert.equal((await report(copy, {})).state, 'ended', 'the storage host reported first, no renter sync');
  const deadline = (await rental(id)).stop_at;
  for (const rid of [id, card, copy]) {
    const row = await rental(rid);
    assert.equal(row.end_reason, 'stop_timer');
    assert.deepEqual(row.ended_at, deadline);
  }
  for (const rid of [kept, alone]) assert.equal((await rental(rid)).state, 'starting');
  assert.equal((await offerUsed(gpu.id)).slots, 1);
  assert.equal((await offerUsed(store.id)).gb, 1);
  assert.equal(await credits(uid), 198 * CREDIT, 'no refund on an online copy and no extra 30-day charge');
  await report(id, { cpu_core_s: 60 });
  await report(id, { cpu_core_s: 60 });
  const final = (await db.query('select period_s, cost_micro from usage_reports where rental_id = $1', [id])).rows;
  assert.deepEqual(final.map((row) => [Number(row.period_s), Number(row.cost_micro)]), [[60, 600000]]);
  assert.equal(await credits(uid), 198 * CREDIT - 600000);
});

async function timedStorage(name, computerLimit = null) {
  const host = await user(`${name}-host`);
  const h = await device(host, `${name}-host`);
  const offer = await share(host, h, undefined, { cpu_core_h: 12 * CREDIT });
  const store = await db.call(host, 'upsert_offer', {
    p_device: h, p_kind: 'storage', p_active: true, p_cap: { gb: 10 }, p_prices: { gb: 6 * CREDIT },
  });
  const uid = await user(`${name}-renter`);
  const dev = await device(uid, `${name}-renter`);
  const { rental_id: pc } = await db.call(uid, 'create_rental', {
    p_offer: offer.id, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false,
    p_computer_limit_micro: computerLimit,
  });
  const buy = (keep) => db.call(uid, 'create_storage_rentals', {
    p_pc: pc, p_keep_files: keep, p_renter_device: dev, p_agreed_rules: '1',
    p_copies: [{ offer_id: store.id, gb: 1, cost_micro: 6 * CREDIT }],
  });
  const [copy] = await buy(false);
  const set = (time) => db.call(uid, 'set_rental_timer', { p_rental: pc, p_device: dev, p_stop_at: time });
  const sync = () => db.call(uid, 'device_sync', { p_device: dev });
  const report = (id) => db.call(host, 'report_usage', { p_device: h, p_rental: id, p_usage: { cpu_core_s: 600 } });
  await set(new Date(Date.now() + 3600000).toISOString());
  return { host, h, uid, pc, copy, buy, set, sync, report };
}

test('PC timer: a fresh online copy costs the full period; an offline copy refunds unpaid days only once', async () => {
  for (const online of [true, false]) {
    const { host, h, uid, pc, copy, sync } = await timedStorage(`short-${online}`);
    const before = await credits(host);
    if (!online) await db.query("update devices set last_seen = now() - interval '16 minutes' where id = $1", [h]);
    await db.query("update rentals set stop_at = now() - interval '1 second' where id = $1", [pc]);
    // A click on Stop copy can arrive after the deadline but ahead of the next heartbeat.
    await db.call(uid, 'end_rental', { p_rental: copy });
    await sync();
    await db.call(uid, 'end_rental', { p_rental: pc });
    const row = await rental(copy);
    assert.equal(row.end_reason, 'stop_timer');
    assert.deepEqual(row.ended_at, (await rental(pc)).stop_at);
    assert.equal(row.storage_days_paid, online ? 30 : 0);
    assert.equal(Number(row.charged_micro), online ? 6 * CREDIT : 0);
    assert.equal(await credits(uid), (online ? 194 : 200) * CREDIT);
    assert.equal(await credits(host) - before, online ? 3 * CREDIT : 0);
  }
});

test('PC timer: renewal notices exclude copies stopping by renewal and return if the timer is removed', async () => {
  const { uid, pc, copy, buy, set, sync, report } = await timedStorage('timed-warning');
  const [kept] = await buy(true);
  await db.query("update rentals set storage_period_at = date_trunc('milliseconds', now()) - interval '28 days' where id in ($1, $2)", [copy, kept]);
  await limits(uid, 'start', 1);
  const renewal = new Date((await rental(copy)).storage_period_at.getTime() + 30 * 86400000).toISOString();
  await set(new Date(Date.parse(renewal) + 1000).toISOString());
  assert.equal(Date.parse((await sync()).renting.find((r) => r.rental_id === copy).storage_renews_at), Date.parse(renewal));
  await set(renewal);
  await report(copy);
  await report(kept);
  const mine = await sync();
  const warnings = (s) => s.inbox.filter((i) => i.kind === 'storage_renew_low').map((i) => i.payload.need_micro);
  assert.deepEqual(warnings(mine), [6 * CREDIT]);
  assert.equal(mine.renting.find((r) => r.rental_id === copy).storage_renews_at, null);
  assert.ok(mine.renting.find((r) => r.rental_id === kept).storage_renews_at);
  assert.equal((await rental(copy)).storage_warned_at, null);
  await set(null);
  await report(copy);
  const resumed = await sync();
  assert.ok(resumed.renting.find((r) => r.rental_id === copy).storage_renews_at);
  assert.deepEqual(warnings(resumed), [6 * CREDIT, 12 * CREDIT]);
  await db.call(uid, 'end_rental', { p_rental: pc });
  assert.equal((await rental(copy)).end_reason, 'renter_stopped');
  assert.equal((await rental(kept)).state, 'active');
});

test('PC timer: an earlier spending limit leaves prepaid storage available until the original deadline', async () => {
  for (const reason of ['wallet_limit', 'computer_limit']) {
    const { uid, pc, copy, report } = await timedStorage(`early-${reason}`, reason === 'computer_limit' ? CREDIT : null);
    if (reason === 'wallet_limit') await limits(uid, 'start', 1);
    await rewind(pc, 600);
    await report(pc);
    const stopped = await rental(pc);
    assert.equal(stopped.end_reason, reason);
    assert.equal(Number(stopped.charged_micro), CREDIT);
    assert.deepEqual((await rental(copy)).stop_at, stopped.stop_at);
    assert.equal((await report(copy)).state, 'active');
    await db.query("update rentals set stop_at = now() - interval '1 second' where id = $1", [copy]);
    assert.equal((await report(copy)).state, 'ended');
    assert.equal((await rental(copy)).end_reason, 'stop_timer');
    assert.equal(await credits(uid), 193 * CREDIT);
  }
});

test('Storage spends only the Wallet budget: full periods, a renewal warning, and no early stop', async () => {
  const host = await user('storage-limit-host');
  const h = await device(host, 'storage-limit-host');
  const pc = await share(host, h);
  const store = await db.call(host, 'upsert_offer', {
    p_device: h, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: 2 * CREDIT },
  });
  const uid = await user('storage-limit-user');
  const dev = await device(uid, 'storage-limit-dev');
  const rent = (offer, spec, extra) => db.call(uid, 'create_rental', {
    p_offer: offer.id, p_renter_device: dev, p_spec: spec, p_backup: false, ...extra,
  });
  await limits(uid, 'start', 20);
  const running = await rent(pc, { cores: 1, ram_gb: 1, disk_gb: 1 }, { p_computer_limit_micro: CREDIT });
  await assert.rejects(rent(store, { gb: 5 }, { p_budget_pc: running.rental_id }), /your running computer/);
  const copy = await rent(store, { gb: 5 });
  await assert.rejects(rent(store, { gb: 6 }), /Wallet limit left/);
  assert.equal(Number((await rental(running.rental_id)).computer_left_micro), CREDIT);
  const day = async (days) => {
    await db.query(`update rentals set storage_period_at = now() - make_interval(days => $2) where id = $1`, [copy.rental_id, days]);
    return db.call(host, 'report_usage', { p_rental: copy.rental_id, p_device: h, p_usage: {} });
  };
  assert.equal((await day(30)).state, 'active');
  assert.equal((await rental(running.rental_id)).end_reason, 'wallet_limit');
  assert.equal((await day(27)).state, 'active');
  assert.equal((await day(29)).state, 'active');
  const mine = await db.call(uid, 'device_sync', { p_device: dev });
  const warnings = mine.inbox.filter((x) => x.kind === 'storage_renew_low');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].payload.wallet_limit, true);
  assert.equal((await day(30)).state, 'ended');
  assert.equal((await rental(copy.rental_id)).end_reason, 'storage_wallet_limit');
  assert.equal(await credits(uid), 180 * CREDIT);
});

test('Storage checkout: the last copy can fail without charging, reserving or stopping the PC', async () => {
  const uid = await user('quoted-renter');
  const dev = await device(uid, 'quoted-dev');
  const host = await user('quoted-host');
  const h = await device(host, 'quoted-main');
  const pc = await share(host, h);
  const args = { p_offer: pc.id, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false };
  await assert.rejects(db.call(uid, 'create_rental', { ...args, p_expected_prices: { ...pc.prices, cpu_core_h: 1 } }), /price changed/);
  const running = await db.call(uid, 'create_rental', { ...args, p_expected_prices: pc.prices });
  const storage = (d, price) => db.call(host, 'upsert_offer', {
    p_device: d, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: price * CREDIT },
  });
  const a = await storage(h, 2);
  const b = await storage(await device(host, 'quoted-secondary'), 3);
  const copies = [{ offer_id: a.id, gb: 10, cost_micro: 20 * CREDIT }, { offer_id: b.id, gb: 10, cost_micro: 30 * CREDIT }];
  const buy = (items, parent = running.rental_id) => db.call(uid, 'create_storage_rentals', {
    p_renter_device: dev, p_copies: items, p_agreed_rules: '1', p_pc: parent,
  });
  await assert.rejects(buy([]), /Review the storage/);
  await assert.rejects(buy(copies, crypto.randomUUID()), /no longer available/);
  await assert.rejects(buy([copies[0], { ...copies[1], cost_micro: 30 * CREDIT - 1 }]), /price changed/);
  await assert.rejects(buy([copies[0], { ...copies[1], gb: 101 }]), /free space/);
  await assert.rejects(buy([copies[0], { ...copies[1], gb: 80, cost_micro: 240 * CREDIT }]), /not enough credits/);
  await limits(uid, 'start', 35);
  await assert.rejects(buy(copies), /Wallet limit left/);
  assert.equal((await db.call(uid, 'ensure_profile')).wallet_left_micro, 35 * CREDIT);
  await limits(uid, 'start', 50);
  await assert.rejects(buy(copies), /Wallet limit left over/);
  assert.equal((await rental(running.rental_id)).state, 'starting');
  assert.equal(await credits(uid), 200 * CREDIT);
  assert.equal((await offerUsed(a.id)).gb, 0);
  assert.equal((await offerUsed(b.id)).gb, 0);
  assert.equal((await db.query("select 1 from ledger where user_id = $1 and reason = 'rent'", [uid])).rows.length, 0);
  await limits(uid, 'start', 51);
  const ids = await buy(copies);
  assert.equal(ids.length, 2);
  assert.deepEqual(await Promise.all(ids.map(async (id) => (await rental(id)).host_offer)), [a.id, b.id]);
  assert.equal(await credits(uid), 150 * CREDIT);
  assert.equal((await db.call(uid, 'ensure_profile')).wallet_left_micro, CREDIT);
});

test('Storage renewals: one warning for the combined bill, including Wallet allowance and exact funds', async () => {
  const hosts = [];
  for (const price of [2, 3]) {
    const host = await user(`combined-host-${price}`);
    const h = await device(host, `combined-dev-${price}`);
    const offer = await db.call(host, 'upsert_offer', {
      p_device: h, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: price * CREDIT },
    });
    hosts.push({ host, h, copy: { offer_id: offer.id, gb: 10, cost_micro: price * 10 * CREDIT } });
  }
  for (const [name, balance, allowance, renewed] of [['low', 35, null, 1], ['exact', 50, null, 2], ['capped', 150, 35, 1], ['short', 19, null, 0]]) {
    const uid = await user(`combined-${name}`);
    const dev = await device(uid, `combined-dev-${name}`);
    const ids = await db.call(uid, 'create_storage_rentals', {
      p_renter_device: dev, p_copies: hosts.map((x) => x.copy), p_agreed_rules: '1',
    });
    const initial = (await db.call(uid, 'device_sync', { p_device: dev })).renting;
    assert.ok(initial.every((x) => Date.parse(x.storage_renews_at) - Date.parse(x.started_at) === 30 * 86400000));
    assert.equal(initial.reduce((s, x) => s + x.storage_period_micro, 0), 50 * CREDIT);
    await db.query('update profiles set credits_micro = $2 where id = $1', [uid, balance * CREDIT]);
    if (allowance) await limits(uid, 'start', allowance);
    const day = async (n) => {
      await db.query('update rentals set storage_period_at = now() - make_interval(days => $2) where renter = $1', [uid, n]);
      return Promise.all(hosts.map(({ host, h }, i) => db.call(host, 'report_usage', {
        p_device: h, p_rental: ids[i], p_usage: {},
      })));
    };
    await day(27);
    await day(29);
    const warnings = (await db.call(uid, 'device_sync', { p_device: dev })).inbox.filter((x) => x.kind === 'storage_renew_low');
    assert.equal(warnings.length, renewed === 2 ? 0 : 1, name);
    if (warnings.length) {
      assert.equal(warnings[0].payload.need_micro, 50 * CREDIT);
      assert.equal(warnings[0].payload.wallet_limit, !!allowance);
    }
    assert.equal((await day(30)).filter((x) => x.state === 'active').length, renewed);
    assert.equal(await credits(uid), (balance - [0, 20, 50][renewed]) * CREDIT);
  }
});

// ---------------------------------------------------------------------------- v8: app versions, Help

test('app versions: compatible PC and phone builds can sign in, older apps are out of support', async () => {
  const info = await db.call(null, 'hub_info');
  assert.equal(info.hub, 17);
  assert.equal(info.latest, APP_VERSION);
  assert.equal(info.min, '0.0.1.7');
  assert.equal(info.active_min, '0.0.3.0', 'V0.0.1.7 to V0.0.2.1 are view only');
  assert.match(info.download, /^https:\/\/github\.com\/Ishaanplaysz\/FastCompute\/releases\/latest$/);
  assert.equal(info.support, 'Support.FastCompute@gmail.com');
  await assert.rejects(db.call(null, 'ensure_profile'), /not signed in/, 'only hub_info works signed out');

  const u = await user('versions');
  const as = (v) => db.call(u, 'ensure_profile', {}, { 'x-fastcompute-version': v === undefined ? null : v });
  const phone = require('../android/release.json');
  for (const ok of ['0.0.1.7', '0.0.1.8', '0.0.1.9', '0.0.2.0', 'V0.0.2.0', '0.0.2', '0.0.2.1', phone.hubVersion, APP_VERSION]) assert.ok(await as(ok), `${ok} works`);
  const outOfSupport = (version) => assert.rejects(as(version), (e) =>
    e.message.includes(`This version of FastCompute (V${version}) is out of support. Please update to the newest version (V${APP_VERSION})`));
  await outOfSupport('0.0.1.6');
  await outOfSupport('0.0.1.2');
  await assert.rejects(as('0.0.0.9'), /out of support/);
  // Apps that don't say their version (or say nonsense) count as 0.0.1.3: out of support since V0.0.1.6.
  await assert.rejects(as(undefined), /\(V0\.0\.1\.3\) is out of support.*releases\/latest/);
  await assert.rejects(as('0.0.1.3'), /out of support/);
  await assert.rejects(as('not-a-version'), /out of support/);

  // A hub that serves only one series (min_app 0.0.2.0) puts V0.0.1.9 out of support.
  const { rows: [m] } = await db.query('select min_app from hub_meta where id = 1');
  await db.query(`update hub_meta set min_app = '0.0.2.0'`);
  try {
    await outOfSupport('0.0.1.9');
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

// V0.0.2.1 is view only since V0.0.3.0. For one test: rent and share with it again, but not with older ones.
async function allowPreviousApp(t) {
  const { rows: [m] } = await db.query('select active_min_app from hub_meta where id = 1');
  await db.query(`update hub_meta set active_min_app = '0.0.2.1' where id = 1`);
  t.after(() => db.query('update hub_meta set active_min_app = $1 where id = 1', [m.active_min_app]));
}

test('offer prices: enforce unit limits, clamp legacy hosts and always allow turning off', async (t) => {
  await allowOldApps(t);
  const host = await user('cap-host');
  const hostDev = await device(host, 'pc-cap-host');
  const caps = { minipc: { cores: 2, ram_gb: 4, disk_gb: 10 }, gpu: { slots: 1 }, storage: { gb: 10 } };
  const up = (kind, prices, headers = NEW_APP) => db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: kind, p_active: true, p_cap: caps[kind], p_prices: prices, p_internet: true,
  }, headers);
  const most = 100 * CREDIT;
  for (const [kind, key] of [['minipc', 'ram_gb_h'], ['minipc', 'disk_gb_day'], ['minipc', 'net_gb'], ['storage', 'gb']]) {
    await assert.rejects(up(kind, { [key]: most + 1 }), /That price is too high\. The most is 100 credits\./, key);
    assert.equal((await up(kind, { [key]: most })).prices[key], most, `${key}: 100 credits is fine`);
  }
  for (const old of [OLD_APP, { 'x-fastcompute-version': '0.0.1.4' }]) {
    assert.equal((await up('minipc', { cpu_core_h: 500 * CREDIT }, old)).prices.cpu_core_h, 50 * CREDIT, 'an older app is lowered, not refused');
    assert.equal((await up('gpu', { gpu_min: 101 * CREDIT }, old)).prices.gpu_min, Math.floor(250 * CREDIT / 60));
  }
  await assert.rejects(up('minipc', { cpu_core_h: -1 }), /price cpu_core_h out of range/);
  const off = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: false, p_cap: caps.minipc, p_prices: { cpu_core_h: 500 * CREDIT }, p_internet: true,
  }, NEW_APP);
  assert.deepEqual([off.active, off.prices.cpu_core_h], [false, 50 * CREDIT], 'turning a share off always works (the price is lowered)');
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

// ---------------------------------------------------------------------------- v17: the owner, mods, "Delete my account"

// The owner and mods sign in with Google (the other accounts here are made-up 'dev' ones).
async function googleUser(name, full_name = name.replaceAll('-', ' ')) {
  const uid = await db.upsertUser({ provider: 'google', sub: name, email: `${name}@gmail.test`, meta: full_name ? { full_name } : {} });
  await db.call(uid, 'ensure_profile', { p_pc_code: pcCode(name) });
  await db.query('update profiles set use_days = 7 where id = $1', [uid]);
  await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  return uid;
}
let boss; // the owner, from the first test on
const act = (uid, p_action, p_user, more = {}) => db.call(uid, 'mod_act', { p_action, p_user, p_request: crypto.randomUUID(), ...more });
const setRights = (uid, p_user, p_rights, p_request = crypto.randomUUID()) => db.call(uid, 'mod_set_rights', { p_user, p_rights, p_request });
async function mod(name, rights) {
  const uid = await googleUser(name);
  await setRights(boss, uid, rights);
  return uid;
}
const modLog = async (target) => (await db.query('select action, delta_micro, reason from mod_log where target = $1 order by id', [target]))
  .rows.map((l) => [l.action, l.delta_micro === null ? null : Number(l.delta_micro), l.reason]);
const NOT_STAFF = /Only the owner and mods can do this/;
const NO_RIGHT = /The owner has not given you the right/;

test('v17 owner: only the SQL Editor chooses one, only a known Google account, and never a second one', async () => {
  const setOwner = async (id) => (await db.query('select admin_set_owner($1) as j', [id])).rows[0].j;
  const first = await googleUser('own-first');
  const dev = await user('own-dev');
  const banned = await googleUser('own-banned');
  await db.query(`update profiles set banned_at = now() where id = $1`, [banned]);

  // nobody is the owner yet: nobody can do anything
  await assert.rejects(setRights(first, first, ['ban']), NOT_STAFF);
  await assert.rejects(act(first, 'add_credits', dev, { p_amount_micro: CREDIT }), NOT_STAFF);
  await assert.rejects(db.call(first, 'mod_find_user', { p_who: 'own-dev' }), NOT_STAFF);
  await assert.rejects(db.call(first, 'mod_overview'), NOT_STAFF);

  await assert.rejects(db.call(first, 'admin_set_owner', { p_user: first }), /unknown function/, 'apps cannot call it');
  for (const [setting, value] of [['request.jwt.claims', '{"role":"service_role"}'], ['request.method', 'POST'], ['request.jwt.claim.sub', first]]) {
    await assert.rejects(db.db.transaction(async (tx) => {
      await tx.query('select set_config($1, $2, true)', [setting, value]);
      await tx.query('select admin_set_owner($1)', [first]);
    }), /only be set in the SQL Editor/, `not through the API either (${setting})`);
  }
  for (const [id, why] of [[null, /no account/], [crypto.randomUUID(), /no account/], [dev, /sign in with Google/], [banned, /banned/]]) {
    await assert.rejects(setOwner(id), why);
  }
  assert.equal((await db.query('select owner_id from hub_meta')).rows[0].owner_id, null);

  assert.deepEqual(await setOwner(first), { ok: true, name: 'own first' });
  assert.deepEqual(await setOwner(first), { ok: true, name: 'own first' });
  await assert.rejects(setOwner(await googleUser('own-second')), /already an owner/);
  assert.deepEqual((await db.call(first, 'ensure_profile')).mod_permissions, ['owner']);
  boss = first;
});

test('v17 mods: only the owner gives rights, and one that is taken away stops at once', async () => {
  const uid = await googleUser('rights-mod');
  const friend = await googleUser('rights-friend');
  const target = await user('rights-target');
  const request = crypto.randomUUID();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await setRights(boss, uid, ['stop_share', 'ban', 'ban'], request), { ok: true, rights: ['ban', 'stop_share'] });
  }
  assert.equal((await modLog(uid)).length, 1, 'sent twice, done once');
  await assert.rejects(setRights(boss, uid, ['ban'], request), /already used/);
  await assert.rejects(setRights(boss, friend, ['ban', 'stop_share'], request), /already used/);
  assert.deepEqual((await db.call(uid, 'ensure_profile')).mod_permissions, ['ban', 'stop_share']);

  for (const [who, whom, rights, why] of [
    [uid, uid, ['add_credits'], /Only the owner can do this/],
    [uid, friend, ['ban'], /Only the owner can do this/],
    [target, target, ['ban'], NOT_STAFF],
    [boss, boss, ['ban'], /You are the owner/],
    [boss, friend, ['owner'], /Something is missing/],
    [boss, friend, { ban: true }, /Something is missing/],
    [boss, friend, null, /Something is missing/],
    [boss, target, ['ban'], /signs in with Google/],
    [boss, crypto.randomUUID(), ['ban'], /no account/],
  ]) await assert.rejects(setRights(who, whom, rights), why);
  await assert.rejects(act(uid, 'add_credits', target, { p_amount_micro: CREDIT }), NO_RIGHT);
  assert.deepEqual((await db.query('select user_id, permissions from moderators')).rows, [{ user_id: uid, permissions: ['ban', 'stop_share'] }]);

  assert.deepEqual(await setRights(boss, uid, []), { ok: true, rights: [] });
  await assert.rejects(act(uid, 'ban', target, { p_reason: 'spam' }), NOT_STAFF);
  await assert.rejects(db.call(uid, 'mod_find_user', { p_who: 'rights' }), NOT_STAFF);
  await assert.rejects(db.call(uid, 'mod_overview'), NOT_STAFF);
  assert.equal((await db.call(uid, 'ensure_profile')).mod_permissions ?? null, null);
});

test('v17 mods: credits have limits and a credit history, count once per request, and never go to yourself', async () => {
  const uid = await mod('money-mod', ['add_credits', 'remove_credits']);
  const other = await mod('money-mod-2', ['add_credits']);
  const p = await user('money-target');
  const start = await credits(p);
  const gift = { p_request: crypto.randomUUID(), p_amount_micro: 50 * CREDIT, p_reason: '  for a failed\n rental ' };
  assert.deepEqual(await act(uid, 'add_credits', p, gift), { ok: true, repeated: false });
  assert.deepEqual(await act(uid, 'add_credits', p, gift), { ok: true, repeated: true });
  assert.equal(await credits(p), start + 50 * CREDIT);
  await assert.rejects(act(uid, 'add_credits', p, { ...gift, p_amount_micro: 60 * CREDIT }), /already used/);
  await assert.rejects(act(uid, 'remove_credits', p, gift), /already used/);
  await assert.rejects(act(other, 'add_credits', p, gift), /already used/);
  await act(uid, 'remove_credits', p, { p_amount_micro: 20 * CREDIT });
  const { rows } = await db.query(`select reason, delta_micro::float8 as n from ledger where user_id = $1 and reason like 'mod%' order by id`, [p]);
  assert.deepEqual(rows, [{ reason: 'mod_added', n: 50 * CREDIT }, { reason: 'mod_removed', n: -20 * CREDIT }]);
  assert.deepEqual(await modLog(p), [['add_credits', 50 * CREDIT, 'for a failed rental'], ['remove_credits', -20 * CREDIT, null]]);

  const twin = await user('money-twin', { pc: 'money-mod' }); // (signed in on the mod's PC)
  const has = await credits(p);
  for (const [who, action, whom, amount, why] of [
    [uid, 'add_credits', uid, CREDIT, /your own account/],
    [boss, 'add_credits', boss, CREDIT, /your own account/],
    [uid, 'add_credits', twin, CREDIT, /same PC or internet connection as yours/],
    [uid, 'remove_credits', boss, CREDIT, /Nobody can do this to the owner/],
    [uid, 'add_credits', other, CREDIT, /Only the owner can do this to a mod/],
    [other, 'remove_credits', p, CREDIT, NO_RIGHT],
    [p, 'add_credits', p, CREDIT, NOT_STAFF],
    [uid, 'add_credits', p, 10_000 * CREDIT + 1, /At most 10000 credits at once/],
    [boss, 'add_credits', p, 1_000_000 * CREDIT + 1, /At most 1000000 credits at once/],
    [uid, 'add_credits', p, 0, /Write how many credits/],
    [uid, 'add_credits', p, -CREDIT, /Write how many credits/],
    [uid, 'remove_credits', p, null, /Write how many credits/],
    [uid, 'remove_credits', p, has + 1, /This person only has 230 credits/],
    [uid, 'add_credits', crypto.randomUUID(), CREDIT, /no account/],
    [uid, 'double_credits', p, CREDIT, /Something is missing/],
  ]) await assert.rejects(act(who, action, whom, { p_amount_micro: amount }), why);
  await assert.rejects(act(uid, 'add_credits', p, { p_amount_micro: CREDIT, p_request: null }), /Something is missing/);
  assert.equal(await credits(p), has, 'a refusal changes nothing');
  await act(uid, 'remove_credits', p, { p_amount_micro: has });
  assert.equal(await credits(p), 0);

  // In 24 hours a mod adds at most 50,000 credits (removing counts apart) and does at most 100 things.
  await db.query(`insert into mod_log (actor, action, delta_micro, created_at)
                  select $1, 'add_credits', 8000000000, now() - interval '23 hours' from generate_series(1, 5)`, [uid]);
  await act(uid, 'add_credits', p, { p_amount_micro: 9_950 * CREDIT });
  await assert.rejects(act(uid, 'add_credits', p, { p_amount_micro: 1 }), /can add at most 50000 credits in 24 hours/);
  await act(uid, 'remove_credits', p, { p_amount_micro: CREDIT });
  await db.query(`update mod_log set created_at = now() - interval '25 hours' where actor = $1`, [uid]);
  await act(uid, 'add_credits', p, { p_amount_micro: 10_000 * CREDIT });
  await db.query(`insert into mod_log (actor, action) select $1, 'unban' from generate_series(1, 99)`, [uid]);
  await assert.rejects(act(uid, 'add_credits', p, { p_amount_micro: CREDIT }), /100 things in 24 hours/);
  await act(boss, 'add_credits', twin, { p_amount_micro: 1_000_000 * CREDIT });
  assert.equal(await credits(twin), 1_000_000 * CREDIT, 'the owner has other limits (this PC gave its free 200 already)');
});

test('v17 mods: a ban needs a reason and ends everything at once; nobody bans the owner, and only the owner a mod', async () => {
  const uid = await mod('ban-mod', ['ban']);
  const other = await mod('ban-mod-2', ['ban']);
  const bad = await user('ban-target');
  const badDev = await device(bad, 'pc-ban-target');
  const offer = await share(bad, badDev);
  const renter = await user('ban-renter');
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: await device(renter, 'pc-ban-renter'), p_spec: spec, p_backup: false,
  });
  for (const p_reason of [null, ' \n ']) await assert.rejects(act(uid, 'ban', bad, { p_reason }), /Write why/);
  for (const [who, whom, why] of [[uid, boss, /Nobody can do this to the owner/], [uid, other, /Only the owner can do this to a mod/],
    [uid, uid, /your own account/], [boss, boss, /your own account/], [bad, renter, NOT_STAFF]]) {
    await assert.rejects(act(who, 'ban', whom, { p_reason: 'spam' }), why);
  }
  await act(uid, 'ban', bad, { p_reason: 'selling accounts' });
  await assert.rejects(db.call(bad, 'device_sync', { p_device: badDev }), /banned from FastCompute for selling accounts/);
  assert.equal((await rental(r.rental_id)).state, 'ended');
  assert.equal((await db.query('select active from offers where id = $1', [offer.id])).rows[0].active, false);
  await assert.rejects(act(uid, 'ban', bad, { p_reason: 'again' }), /already banned/);
  await act(uid, 'unban', bad);
  await db.call(bad, 'device_sync', { p_device: badDev });
  await assert.rejects(act(uid, 'unban', bad), /not banned/);
  assert.deepEqual(await modLog(bad), [['ban', null, 'selling accounts'], ['unban', null, null]]);

  const twin = await user('ban-twin', { pc: 'ban-mod' });
  await act(boss, 'ban', twin, { p_reason: 'spam' });
  await assert.rejects(act(uid, 'unban', twin), /same PC or internet connection as yours/);

  // a banned mod has no rights, and gets none back with the unban
  await act(boss, 'ban', other, { p_reason: 'banned friends of others' });
  await assert.rejects(act(other, 'ban', bad, { p_reason: 'spam' }), /banned from FastCompute/);
  await assert.rejects(setRights(boss, other, ['ban']), /Unban it first/);
  await act(boss, 'unban', other);
  await assert.rejects(act(other, 'ban', bad, { p_reason: 'spam' }), NOT_STAFF);
});

test('v17 mods: stopping one rental, or one share while its rentals go on', async () => {
  const uid = await mod('stop-mod', ['stop_rental', 'stop_share']);
  const host = await user('stop-host');
  const hostDev = await device(host, 'pc-stop-host');
  const offer = await share(host, hostDev);
  const renter = await user('stop-renter');
  const rentIt = async (who, name) => (await db.call(who, 'create_rental', {
    p_offer: offer.id, p_renter_device: await device(who, name), p_spec: spec, p_backup: false,
  })).rental_id;
  const [a, b, own] = [await rentIt(renter, 'pc-stop-r1'), await rentIt(renter, 'pc-stop-r2'), await rentIt(uid, 'pc-stop-mod')];
  const stranger = await user('stop-stranger');
  for (const [action, whom, p_resource, why] of [
    ['stop_rental', stranger, a, /no such rental/], ['stop_rental', renter, null, /no such rental/],
    ['stop_rental', renter, offer.id, /no such rental/], ['stop_rental', host, own, /Only the owner can stop a rental of the owner or a mod/],
    ['stop_share', renter, offer.id, /no such share/], ['stop_share', host, a, /no such share/],
  ]) await assert.rejects(act(uid, action, whom, { p_resource }), why);

  await act(uid, 'stop_rental', renter, { p_resource: a });
  assert.deepEqual([(await rental(a)).state, (await rental(a)).end_reason], ['ended', 'moderator_stopped']);
  await assert.rejects(act(uid, 'stop_rental', host, { p_resource: a }), /already ended/);
  await act(boss, 'stop_rental', host, { p_resource: own });

  await act(uid, 'stop_share', host, { p_resource: offer.id });
  const shown = async () => (await db.call(host, 'device_sync', { p_device: hostDev })).offers.find((o) => o.id === offer.id);
  assert.equal((await shown()).active, false);
  assert.ok((await shown()).mod_stop, 'the app of the host knows why it is off');
  assert.notEqual((await rental(b)).state, 'ended');
  await assert.rejects(act(uid, 'stop_share', host, { p_resource: offer.id }), /already off/);
});

test('v17 mods: the Mod page finds people by name or ID, and nobody ever gets an email address', async () => {
  const uid = await mod('page-mod', ['stop_share']);
  const person = await googleUser('page-person', 'Fiona Findme');
  const dev = await device(person, 'pc-page');
  const offer = await share(person, dev);
  const renter = await user('page-renter');
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: await device(renter, 'pc-page-r'), p_spec: spec, p_backup: false,
  });
  const { rows: [{ alias }] } = await db.query('select alias from devices where id = $1', [dev]);
  const find = async (who, p_who) => (await db.call(who, 'mod_find_user', { p_who })).users;
  const card = {
    id: person, name: 'Fiona Findme', avatar: null, role: null, rights: [], banned: false, ban_reason: null, credits_micro: 200 * CREDIT,
    rentals: [{ id: r.rental_id, kind: 'minipc', title: `PC, 1 core, 1 GB RAM, 1 GB disk (#${alias})`, side: 'host', state: 'starting' }],
    shares: [{ id: offer.id, kind: 'minipc', title: `PC, 8 cores, 16 GB RAM, 100 GB disk (#${alias})`, state: 'on' }],
  };
  assert.deepEqual(await find(boss, ' FINDME'), [card]);
  assert.deepEqual(await find(uid, 'findme'), [{ ...card, credits_micro: null }], 'credits only for those who may change them');
  for (const id of [person, person.toUpperCase(), `#${(await profile(person)).alias}`, alias.toLowerCase()]) {
    assert.equal((await find(uid, id))[0].id, person);
  }
  assert.deepEqual(await find(uid, crypto.randomUUID()), []);
  for (const short of ['', 'fi', ' #ab ', null]) await assert.rejects(find(uid, short), /at least 3 letters/);
  assert.deepEqual((await find(boss, 'page mod')).map((u) => [u.role, u.rights]), [['mod', ['stop_share']]]);
  assert.equal((await find(uid, boss))[0].role, 'owner');

  // a Google account without a name is called after its email address: only its ID is shown
  const shy = await googleUser('page.secret.mail', null);
  assert.equal((await profile(shy)).display_name, 'page.secret.mail');
  assert.deepEqual(await find(boss, 'page.secret'), []);
  assert.deepEqual(await find(boss, 'page.secret.mail@gmail.test'), []);
  assert.equal((await find(boss, shy))[0].name, `#${(await profile(shy)).alias}`);

  await db.query(`update profiles set public_name = 'Many_' || left(id::text, 8) where id in (select id from profiles order by id limit 12)`);
  assert.equal((await find(boss, 'many_')).length, 10, 'at most 10');
  await db.query(`update profiles set public_name = null where public_name like 'Many\\_%'`);

  await act(uid, 'stop_share', person, { p_resource: offer.id, p_reason: 'wrong specs' });
  assert.equal((await find(uid, person))[0].shares[0].state, 'stopped');
  const mine = await db.call(uid, 'mod_overview');
  assert.deepEqual(mine.mods, []);
  assert.deepEqual(mine.log.map(({ at, ...l }) => l), [{
    actor_name: 'page mod', action: 'stop_share', target_id: person, target_name: 'Fiona Findme', amount_micro: null, rights: null, reason: 'wrong specs',
  }], 'a mod only sees what they did');
  const all = await db.call(boss, 'mod_overview', { p_limit: 500 });
  assert.deepEqual(all.mods.find((m) => m.id === uid), { id: uid, name: 'page mod', avatar: null, rights: ['stop_share'] });
  assert.ok(new Set(all.log.map((l) => l.actor_name)).size > 2, 'the owner sees everything');
  assert.ok(all.log.some((l) => l.action === 'remove_credits' && l.amount_micro === 20 * CREDIT));
  assert.equal((await db.call(boss, 'mod_overview', { p_limit: 2 })).log.length, 2);
  assert.doesNotMatch(JSON.stringify([all, mine, await find(boss, 'mod'), await find(boss, 'page')]), /@|secret/);
});

test('v17 delete_my_account: only the caller\'s own account, never a banned one or the owner\'s', async () => {
  const leaver = await mod('self-leaver', ['ban']);
  const leaverDev = await device(leaver, 'pc-self-leaver');
  const offer = await share(leaver, leaverDev);
  const stays = await user('self-stays');
  const staysDev = await device(stays, 'pc-self-stays');
  await db.call(stays, 'create_rental', { p_offer: offer.id, p_renter_device: staysDev, p_spec: spec, p_backup: false });
  await act(leaver, 'ban', await user('self-banned'), { p_reason: 'spam' });

  await assert.rejects(db.call(null, 'delete_my_account'), /not signed in/);
  await assert.rejects(db.call(stays, 'delete_my_account', { p_who: leaver }), /unknown argument/);
  assert.deepEqual(await db.call(leaver, 'delete_my_account'), { ok: true });
  for (const sql of ['auth.users where id', 'profiles where id', 'devices where owner', 'moderators where user_id', 'ledger where user_id']) {
    assert.equal((await db.query(`select count(*)::int as n from ${sql} = $1`, [leaver])).rows[0].n, 0, sql);
  }
  const { inbox } = await db.call(stays, 'device_sync', { p_device: staysDev });
  assert.ok(inbox.some((i) => i.kind === 'rental_ended' && i.payload.reason === 'account_deleted'), 'the renter hears why it ended');
  assert.ok((await db.call(boss, 'mod_overview')).log.some((l) => l.actor_name === 'Deleted account' && l.reason === 'spam'));
  assert.deepEqual(await db.call(leaver, 'delete_my_account'), { ok: true }, 'the first answer got lost: asking again is fine');

  // Banned or blocked people can't start again this way.
  for (const ban of [`banned_at = now(), ban_reason = 'spam'`, `banned_at = null, ban_until = now() + interval '90 days'`]) {
    await db.query(`update profiles set ${ban} where id = $1`, [stays]);
    await assert.rejects(db.call(stays, 'delete_my_account'), /A banned account can't be deleted in the app: please write to /);
  }
  await assert.rejects(db.call(boss, 'delete_my_account'), /The owner's account can't be deleted in the app/);
  assert.ok(await profile(stays) && await profile(boss));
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
  const { rows: [{ owner_id: owner }] } = await db.query('select owner_id from hub_meta');
  const invite = 'https://discord.gg/ApKMYvJSjB';
  for (const run of [1, 2]) {
    const before = run === 1 ? 'https://discord.gg/an-own-one' : ' ';
    await db.query('update hub_meta set discord_invite = $1', [before]);
    await db.db.exec(setupSql);
    assert.equal((await db.call(host, 'device_sync', { p_device: hostDev })).discord_invite, run === 1 ? before : invite,
      'v17: only an empty Discord invite is filled in');
    assert.deepEqual(await prices('offers', pc.id), { ...lowered, cpu_core_h: 50 * CREDIT }, `run ${run}: the share is lowered to the limits`);
    assert.deepEqual(await prices('rentals', r.rental_id), lowered, 'the running rental retains the original v10 limits');
    assert.deepEqual(await prices('rentals', done.rental_id), v9pc, 'finished rentals stay as they were');
    assert.deepEqual(await prices('offers', store.id), { gb: 2.5 * CREDIT, gb_day: 250000 }, 'storage: 10 days of the old price');
    assert.deepEqual(await prices('rentals', s.rental_id), { gb: 2.5 * CREDIT, gb_day: 250000 });
  }
  const info = await db.call(null, 'hub_info');
  assert.deepEqual([info.hub, info.discord_invite, info.backup_extra], [17, invite, 0.15]);
  assert.equal((await db.query('select owner_id from hub_meta')).rows[0].owner_id, owner, 'the owner stays');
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

const NEW_ADS_APP = { 'x-fastcompute-version': APP_VERSION };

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

const hostControls = (require_approval, daily_window = null) => ({ p_host_controls: { require_approval, daily_window } });
function utcWindow(from, to) {
  const now = Date.now();
  const hour = (n) => new Date(now + n * 3600_000).toISOString().slice(11, 16);
  return { start: hour(from), end: hour(to), zone: 'UTC' };
}

test('PC hours: local, start inclusive, end exclusive, including overnight and daylight saving', async () => {
  const open = async (w, at) => (await db.query(
    'select _pc_window_open($1::jsonb, $2::timestamptz) as ok', [JSON.stringify(w), at])).rows[0].ok;
  const night = { start: '22:00', end: '06:00', zone: 'Asia/Kolkata' };
  assert.equal(await open(night, '2026-03-10T16:29:59Z'), false);
  assert.equal(await open(night, '2026-03-10T16:30:00Z'), true);
  assert.equal(await open(night, '2026-03-11T00:29:59Z'), true);
  assert.equal(await open(night, '2026-03-11T00:30:00Z'), false);
  const day = { start: '09:00', end: '17:00', zone: 'America/New_York' };
  assert.equal(await open(day, '2026-01-10T13:00:00Z'), false);
  assert.equal(await open(day, '2026-07-10T13:00:00Z'), true);
  assert.equal(await open(day, '2026-07-10T21:00:00Z'), false);

  const h = await slotRenter('hours-host');
  const publish = (w) => slotShare(h.uid, h.dev, spec, 1, hostControls(false, w));
  await assert.rejects(publish({ ...day, start: '24:00' }), /start and end/);
  await assert.rejects(publish({ ...day, start: day.end }), /start and end/);
  await assert.rejects(publish({ ...day, zone: 'Nowhere' }), /time zone/);
  await assert.rejects(slotShare(h.uid, h.dev, spec, 1, { ...hostControls(true), p_share_as: 'cpu' }), /whole PC/);
  await assert.rejects(db.call(h.uid, 'upsert_offer', { p_device: h.dev, p_kind: 'storage', p_active: true,
    p_cap: { gb: 2 }, p_prices: {}, p_internet: true, ...hostControls(false, day) }), /whole PC/);
});

test('PC approval: a place only until yes, then a backup; closing hours keeps the rental and reserved failover', async (t) => {
  await allowPreviousApp(t);
  assert.equal((await db.call(null, 'hub_info')).host_controls, true);
  const host = await slotRenter('ask-main');
  const renter = await slotRenter('ask-renter');
  const standby = await slotRenter('ask-backup');
  const closed = await slotRenter('ask-closed');
  const gated = await slotRenter('ask-gated');
  const big = { cores: 251, ram_gb: 900, disk_gb: 10 }; // exclude other tests' hosts
  const publish = (pc, ...settings) => slotShare(pc.uid, pc.dev, big, 1, hostControls(...settings));
  const offer = await publish(host, true, utcWindow(-1, 1));
  const spare = await publish(standby, false);
  await publish(closed, false, utcWindow(1, 2));
  await publish(gated, true);
  await db.query('update profiles set trust_minipc = 90 where id = any($1)', [[closed.uid, gated.uid]]);
  const legacy = { 'x-fastcompute-version': '0.0.2.1' };
  const market = (headers) => db.call(renter.uid, 'list_offers', { p_kind: 'minipc', p_need: big, p_limit: 50 }, headers);
  const listed = (await market()).find((o) => o.offer_id === offer.id);
  assert.equal(listed.require_approval, true);
  assert.doesNotMatch(JSON.stringify(listed), /daily_window|window_open|UTC/);
  assert.deepEqual((await market(legacy)).map((o) => o.offer_id), [spare.id]);
  const args = { p_offer: offer.id, p_renter_device: renter.dev, p_spec: big, p_backup: true, p_computer_limit_micro: 10 * CREDIT };
  await assert.rejects(db.call(renter.uid, 'create_rental', args, legacy), /not available/);
  await assert.rejects(rentSpec(renter.uid, renter.dev, offer.id, { ...big, expected_approval: false }), /approval changed/);
  const r = await db.call(renter.uid, 'create_rental', args);
  const id = r.rental_id;
  assert.deepEqual([r.state, r.started_at, r.has_standby, r.backup_charging], ['requested', null, false, false]);
  assert.equal(Date.parse(r.request_expires_at) - Date.parse(r.created_at), 600_000);
  assert.deepEqual(Object.keys(r.host), ['alias']);
  assert.equal((await db.call(renter.uid, 'check_failover', { p_rental: id })).host, null);
  const hosting = async () => (await db.call(host.uid, 'device_sync', { p_device: host.dev })).hosting[0];
  assert.equal((await hosting()).renter_pubkey, null);
  assert.deepEqual((await db.call(host.uid, 'account_overview')).requests, [], 'not a Bonus-hours request');
  assert.deepEqual(await offerUsed(offer.id), big);
  assert.deepEqual(await offerUsed(spare.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
  await db.call(renter.uid, 'rental_ready', { p_rental: id });
  await db.call(host.uid, 'report_usage', { p_rental: id, p_device: host.dev, p_usage: { cpu_core_s: 3600 } });
  const pending = await rental(id);
  assert.deepEqual([pending.ready_at, pending.host_up_at, pending.standby_device, Number(pending.charged_micro)], [null, null, null, 0]);
  await assert.rejects(db.call(renter.uid, 'relay_send', { p_rental: id, p_device: renter.dev, p_link: '12345678',
    p_to: await pubkeyOf(host.dev), p_payload: {} }), /rental has ended/);
  const gpu = await db.call(host.uid, 'upsert_offer', { p_device: host.dev, p_kind: 'gpu', p_active: true,
    p_cap: { slots: 1 }, p_prices: {}, p_internet: true });
  await assert.rejects(rentSpec(renter.uid, renter.dev, gpu.id, {}, { p_budget_pc: id }), /running computer/);
  await assert.rejects(rentSpec(renter.uid, renter.dev, gpu.id, {}, { p_stop_with_pc: id }), /running computer/);
  const store = await db.call(host.uid, 'upsert_offer', { p_device: host.dev, p_kind: 'storage', p_active: true,
    p_cap: { gb: 10 }, p_prices: { gb: CREDIT }, p_internet: true });
  for (const keep of [true, false]) await assert.rejects(db.call(renter.uid, 'create_storage_rentals', {
    p_renter_device: renter.dev, p_copies: [{ offer_id: store.id, gb: 1, cost_micro: CREDIT }],
    p_agreed_rules: '1', p_pc: id, p_keep_files: keep,
  }), /No storage was charged/);
  assert.equal(await credits(renter.uid), 200 * CREDIT);
  assert.deepEqual(await offerUsed(store.id), { gb: 0 });
  const yes = { p_rental: id, p_accept: true };
  await assert.rejects(db.call(renter.uid, 'answer_rental_request', yes), /not your rental/);
  assert.equal((await db.call(host.uid, 'answer_rental_request', yes)).state, 'starting');
  await assert.rejects(db.call(host.uid, 'answer_rental_request', yes), /already answered/);
  const started = await rental(id);
  assert.ok(started.started_at);
  assert.equal(started.standby_device, standby.dev, 'no new standby outside hours or needing approval');
  assert.equal((await hosting()).renter_pubkey, await pubkeyOf(renter.dev));

  await publish(host, true, utcWindow(1, 2));
  await publish(standby, true, utcWindow(1, 2));
  await db.call(renter.uid, 'rental_ready', { p_rental: id });
  assert.ok((await rental(id)).ready_at);
  assert.equal((await db.call(host.uid, 'end_rental', { p_rental: id })).state, 'failover');
  assert.equal((await rental(id)).host_device, standby.dev);
  await db.call(renter.uid, 'end_rental', { p_rental: id });
  await slotShare(host.uid, host.dev, big, 1); // an old publisher omits the controls
  assert.ok(!(await market()).some((o) => o.offer_id === offer.id));
  await assert.rejects(db.call(renter.uid, 'create_rental', args), /not available/);
});

test('PC approval: cancel, no, expiry and a failed recheck release the place without starting or charging', async () => {
  const host = await slotRenter('decision-host');
  const publish = (extra) => slotShare(host.uid, host.dev, spec, 1, { ...hostControls(true), ...extra });
  const answer = (id, accept) => db.call(host.uid, 'answer_rental_request', { p_rental: id, p_accept: accept });
  for (const reason of ['cancel', 'no', 'expired', 'closed', 'off', 'price', 'capacity', 'wallet', 'credits']) {
    const renter = await slotRenter(`decision-${reason}`);
    const o = await publish();
    const { rental_id: id } = await rentSpec(renter.uid, renter.dev, o.id, { ...spec, expected_approval: true });
    if (reason === 'cancel') await db.call(renter.uid, 'end_rental', { p_rental: id });
    else if (reason === 'no') await answer(id, false);
    else {
      if (reason === 'expired') await db.query("update rentals set request_expires_at = now() - interval '1 second' where id = $1", [id]);
      if (reason === 'closed') await publish(hostControls(true, utcWindow(1, 2)));
      if (reason === 'off') await publish({ p_active: false });
      if (reason === 'price') await publish({ p_prices: { cpu_core_h: 2 * CREDIT } });
      if (reason === 'capacity') await publish({ p_cap: { ...spec, cores: 0 } });
      if (reason === 'wallet') await db.query('update profiles set wallet_left_micro = 0 where id = $1', [renter.uid]);
      if (reason === 'credits') await db.query('update profiles set credits_micro = 0 where id = $1', [renter.uid]);
      assert.equal((await answer(id, true)).state, 'denied', reason);
    }
    const row = await rental(id);
    assert.deepEqual([row.started_at, row.standby_device, Number(row.charged_micro)], [null, null, 0], reason);
    assert.equal(row.end_reason, ({ cancel: 'renter_canceled', no: 'host_denied', expired: 'request_expired' })[reason] || 'request_unavailable');
    assert.deepEqual(await offerUsed(o.id), { cores: 0, ram_gb: 0, disk_gb: 0 }, reason);
  }
});