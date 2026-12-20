'use strict';
// Hub v15 (V0.0.2.1): "Desktop or Server?" (rentals.edition, list_offers servers) and "Why are you renting this?"
// (rentals.use_reason, admin_use_reasons). Same local hub as tests/hub-db.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');

let db;
const pcCode = (name) => crypto.createHash('sha256').update(`test-pc-v15:${name}`).digest('hex');

async function user(name) {
  const uid = await db.upsertUser({ provider: 'dev', sub: `v15-${name}`, email: `v15-${name}@local.test`, meta: { full_name: name } });
  await db.call(uid, 'ensure_profile', { p_pc_code: pcCode(name) });
  await db.query('update profiles set use_days = 7 where id = $1', [uid]);
  await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  return uid;
}

async function device(uid, name, info = { accel: 'tcg' }) {
  const pubkey = crypto.randomBytes(32).toString('base64');
  const d = await db.call(uid, 'register_device', { p_pubkey: pubkey, p_name: name, p_info: info });
  await db.call(uid, 'device_sync', { p_device: d.id, p_info: info });
  return d.id;
}

const share = (uid, dev, kind = 'minipc', cap = { cores: 4, ram_gb: 8, disk_gb: 50 }) => db.call(uid, 'upsert_offer', {
  p_device: dev, p_kind: kind, p_active: true, p_cap: cap, p_prices: {}, p_internet: true,
});

// (Each test rental counts as running at once: the hub allows only a few rentals that are still starting.)
const rent = async (uid, dev, offerId, extra = {}) => {
  const r = await db.call(uid, 'create_rental', {
    p_offer: offerId, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 2, disk_gb: 5 }, p_backup: false, ...extra,
  });
  await db.query(`update rentals set state = 'active', ready_at = now() where id = $1 and state = 'starting'`, [r.rental_id]);
  return r;
};

const row = async (id) => (await db.query('select edition, use_reason, standby_device from rentals where id = $1', [id])).rows[0];

// What a V0.0.2.1 host says about its Ubuntus: the desktops (v12/v13) and now the Servers too.
const NEW_HOST = {
  accel: 'tcg', ubuntu_ready: true, ubuntu_state: 'ready', ubuntu2604_state: 'ready', ubuntu2610_state: 'ready',
  ubuntu_server_state: 'ready', ubuntu_server_pct: 100, ubuntu2604_server_state: 'building', ubuntu2604_server_pct: 42,
  ubuntu2610_server_state: 'idle', ubuntu2610_server_pct: 0,
};
const OLD_HOST = { accel: 'tcg', ubuntu_ready: true, ubuntu_state: 'ready', ubuntu2604_state: 'ready', ubuntu2610_state: 'ready' };

test.before(async () => {
  db = await HubDb.open();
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

test('v15: list_offers says which Ubuntu Servers a PC has (only known names, words and 0 to 100; none on older hosts)', async () => {
  const host = await user('servers-host');
  const hostDev = await device(host, 'pc-servers');
  const offer = await share(host, hostDev);
  const looker = await user('servers-looker');
  await device(looker, 'pc-servers-l');
  const listed = async (info) => {
    await db.call(host, 'device_sync', { p_device: hostDev, p_info: info });
    const list = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
    return list.find((x) => x.offer_id === offer.id).servers;
  };
  assert.deepEqual(await listed(NEW_HOST), {
    ubuntu: { state: 'ready', pct: 100 }, ubuntu2604: { state: 'building', pct: 42 }, ubuntu2610: { state: 'idle', pct: 0 },
  });
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu2604_server_state: 'ready', ubuntu2604_server_pct: 900, ubuntu2610_server_state: 'hacked',
    ubuntu99_server_state: 'ready', ubuntu_server_pct: 5 }), { ubuntu2604: { state: 'ready', pct: 100 } },
  'unknown words and names are left out, numbers stay 0 to 100');
  assert.deepEqual(await listed(OLD_HOST), {}, 'an older app says nothing about Servers');
  const list = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
  assert.deepEqual(list.find((x) => x.offer_id === offer.id).desktops, { ubuntu2604: { state: 'ready', pct: null }, ubuntu2610: { state: 'ready', pct: null } },
    'the desktops stay as they were');
  assert.deepEqual(list.find((x) => x.offer_id === offer.id).real_desktops, {}, 'no real Ubuntu Desktop on an older app');
  // The real Ubuntu Desktops (from the ISO; 26.04 and 26.10 only) the same way.
  await db.call(host, 'device_sync', { p_device: hostDev, p_info: { ...NEW_HOST, ubuntu2604_desktop_state: 'building', ubuntu2604_desktop_pct: 12,
    ubuntu2610_desktop_state: 'ready', ubuntu2610_desktop_pct: 100, ubuntu_desktop_state: 'ready' } });
  const again = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
  assert.deepEqual(again.find((x) => x.offer_id === offer.id).real_desktops,
    { ubuntu2604: { state: 'building', pct: 12 }, ubuntu2610: { state: 'ready', pct: 100 } }, '24.04 has no real one');
});

test('v15: a whole PC keeps Desktop or Server and why it is rented; the host learns only Desktop or Server', async () => {
  const host = await user('edition-host');
  const hostDev = await device(host, 'pc-edition', NEW_HOST);
  const offer = await share(host, hostDev);
  const renter = await user('edition-renter');
  const renterDev = await device(renter, 'pc-edition-r');

  const server = await rent(renter, renterDev, offer.id, { p_edition: 'server', p_use_reason: 'ai' });
  assert.equal(server.edition, 'server', 'the renter gets it back');
  assert.equal(server.use_reason, undefined, 'the answer is not sent back to anyone');
  assert.deepEqual(await row(server.rental_id), { edition: 'server', use_reason: 'ai', standby_device: null });
  const desk = await rent(renter, renterDev, offer.id, { p_edition: 'desktop', p_use_reason: 'gaming' });
  assert.deepEqual(await row(desk.rental_id), { edition: 'desktop', use_reason: 'gaming', standby_device: null });
  const skipped = await rent(renter, renterDev, offer.id, { p_edition: 'desktop', p_use_reason: null });
  assert.equal((await row(skipped.rental_id)).use_reason, null, 'Skip = no answer');
  // An app before V0.0.2.1 calls with the old 7 parameters: it still works, and says nothing.
  const old = await rent(renter, renterDev, offer.id);
  assert.deepEqual(await row(old.rental_id), { edition: null, use_reason: null, standby_device: null });

  await assert.rejects(rent(renter, renterDev, offer.id, { p_edition: 'laptop' }), /bad edition/);
  await assert.rejects(rent(renter, renterDev, offer.id, { p_use_reason: 'mining' }), /bad reason/);

  const sync = await db.call(host, 'device_sync', { p_device: hostDev, p_info: NEW_HOST });
  const hosted = sync.hosting.find((h) => h.rental_id === server.rental_id);
  assert.equal(hosted.edition, 'server');
  assert.equal(hosted.use_reason, undefined, 'the host never sees why');
  const mine = await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.equal(mine.renting.find((x) => x.rental_id === server.rental_id).edition, 'server');
  assert.equal(mine.renting.find((x) => x.rental_id === old.rental_id).edition, null);
});

test('v15: a Server only starts on a host that can make Ubuntu Server; the desktop still works on older hosts', async () => {
  const host = await user('old-host');
  const hostDev = await device(host, 'pc-old', OLD_HOST);
  const offer = await share(host, hostDev);
  const renter = await user('old-renter');
  const renterDev = await device(renter, 'pc-old-r');
  await assert.rejects(rent(renter, renterDev, offer.id, { p_edition: 'server', p_use_reason: 'general' }),
    /This PC can't make Ubuntu Server yet\. Pick Desktop, or another PC\./);
  assert.equal((await db.query('select count(*)::int as n from rentals where host_device = $1', [hostDev])).rows[0].n, 0, 'nothing was rented');
  const desk = await rent(renter, renterDev, offer.id, { p_edition: 'desktop', p_use_reason: 'general' });
  assert.deepEqual(await row(desk.rental_id), { edition: 'desktop', use_reason: 'general', standby_device: null });
});

test('v15: graphics cards and storage keep no edition or reason', async () => {
  const host = await user('parts-host');
  const hostDev = await device(host, 'pc-parts', NEW_HOST);
  const gpu = await share(host, hostDev, 'gpu', { slots: 2 });
  const renter = await user('parts-renter');
  const renterDev = await device(renter, 'pc-parts-r');
  const r = await db.call(renter, 'create_rental', {
    p_offer: gpu.id, p_renter_device: renterDev, p_spec: {}, p_backup: false, p_edition: 'server', p_use_reason: 'gaming',
  });
  assert.deepEqual(await row(r.rental_id), { edition: null, use_reason: null, standby_device: null });
});

test('v15: the backup host of an Ubuntu Server can make Ubuntu Server too', async () => {
  // Only this test's PCs are shared (the other tests' shares stop).
  await db.query('update offers set active = false');
  const main = await user('backup-main');
  const mainDev = await device(main, 'pc-backup-main', NEW_HOST);
  const mainOffer = await share(main, mainDev);
  const oldOne = await user('backup-old');
  const oldDev = await device(oldOne, 'pc-backup-old', OLD_HOST);
  await share(oldOne, oldDev);
  const renter = await user('backup-renter');
  const renterDev = await device(renter, 'pc-backup-r');
  const server = await rent(renter, renterDev, mainOffer.id, { p_backup: true, p_edition: 'server' });
  assert.equal((await row(server.rental_id)).standby_device, null, 'no backup host: the only other PC is older');
  const desk = await rent(renter, renterDev, mainOffer.id, { p_backup: true, p_edition: 'desktop' });
  assert.equal((await row(desk.rental_id)).standby_device, oldDev, 'a desktop can move to the older PC');

  const newer = await user('backup-new');
  const newDev = await device(newer, 'pc-backup-new', NEW_HOST);
  await share(newer, newDev);
  const server2 = await rent(renter, renterDev, mainOffer.id, { p_backup: true, p_edition: 'server' });
  assert.equal((await row(server2.rental_id)).standby_device, newDev);
});

test('v15: admin_use_reasons counts the answers of the last days (admins only); answers go after 90 days', async () => {
  // Only this test's rentals are in the last 60 days (the other tests' ones move back 100 days).
  await db.query(`update rentals set created_at = now() - interval '100 days'`);
  const host = await user('reasons-host');
  const hostDev = await device(host, 'pc-reasons', NEW_HOST);
  const offer = await share(host, hostDev, 'minipc', { cores: 16, ram_gb: 64, disk_gb: 500 });
  const renter = await user('reasons-renter');
  const renterDev = await device(renter, 'pc-reasons-r');
  const ids = [];
  for (const why of ['ai', 'ai', 'ai', 'gaming', 'render', null]) ids.push((await rent(renter, renterDev, offer.id, { p_use_reason: why })).rental_id);
  // A rental from 40 days ago only counts in a longer look back.
  await db.query(`update rentals set created_at = now() - interval '40 days' where id = $1`, [ids[4]]);

  await assert.rejects(db.call(renter, 'admin_use_reasons', { p_days: 30 }), /unknown function/, 'apps can not call it');
  const report = async (days) => Object.fromEntries((await db.query('select reason, label, rentals, percent from admin_use_reasons($1)', [days]))
    .rows.map((x) => [x.reason, [x.label, Number(x.rentals), Number(x.percent)]]));
  const recent = await report(30);
  assert.deepEqual(Object.keys(recent), ['ai', 'gaming', 'render', 'general', 'skipped'], 'all five, always in this order');
  assert.deepEqual(recent.ai, ['AI training / AI use', 3, 60]);
  assert.deepEqual(recent.gaming, ['Gaming', 1, 20]);
  assert.deepEqual(recent.render, ['Video / 3D render', 0, 0]);
  assert.deepEqual(recent.general, ['General', 0, 0]);
  assert.equal(recent.skipped[1], 1);
  const all = await report(60);
  assert.equal(all.render[1], 1);

  // After 90 days only the rental stays: the answer is gone.
  await db.query(`update rentals set created_at = now() - interval '91 days' where id = $1`, [ids[0]]);
  await db.query('select _delete_old_records()');
  assert.equal((await row(ids[0])).use_reason, null);
  assert.equal((await row(ids[1])).use_reason, 'ai', 'newer answers stay');
});
