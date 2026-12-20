'use strict';
// v15 abuse fixes in the hub: free 200 credits (Terms first, at most 3 per internet address in 24 hours), accounts that
// got them on the same IPv6 network are linked (IPv4: Trust Score only), days of use only from real use, fair Trust
// Score, reserved usernames.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');

const CREDIT = 1_000_000;
const SPEC = { cores: 2, ram_gb: 1, disk_gb: 1 };
let db;

const pcCode = (name) => crypto.createHash('sha256').update(`abuse-pc:${name}`).digest('hex');
const from = (ip) => (ip ? { 'x-forwarded-for': ip } : null);

// A new Google account signing in on its own PC from internet address ip (null: no address, like most tests).
async function signUp(name, { ip = null, terms = true, pc = name } = {}) {
  const uid = await db.upsertUser({ provider: 'dev', sub: `abuse-${name}`, email: `abuse-${name}@local.test`, meta: { full_name: name } });
  await db.call(uid, 'ensure_profile', { p_pc_code: pcCode(pc) }, from(ip));
  if (terms) await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' }, from(ip));
  return uid;
}

async function profile(uid) {
  return (await db.query('select * from profiles where id = $1', [uid])).rows[0];
}

async function credits(uid) {
  return Number((await profile(uid)).credits_micro);
}

async function oldAccount(uid, days = 8) {
  await db.query(`update profiles set use_days = 7, created_at = now() - make_interval(days => $2) where id = $1`, [uid, days]);
}

async function device(uid, name) {
  const d = await db.call(uid, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: { accel: 'tcg' } });
  await db.call(uid, 'device_sync', { p_device: d.id });
  return d.id;
}

async function share(uid, dev) {
  return db.call(uid, 'upsert_offer', {
    p_device: dev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_prices: {},
    p_internet: true, p_agreed_host: '1',
  });
}

// A rental that ran for 30 minutes (ready after 1; v15: a mini-PC that was never ready gives no Trust Score) and that the
// renter stopped.
async function servedRental(renter, renterDev, offerId) {
  const r = await db.call(renter, 'create_rental', { p_offer: offerId, p_renter_device: renterDev, p_spec: SPEC, p_backup: false, p_agreed_rules: '1' });
  await db.query(`update rentals set started_at = now() - interval '30 minutes', ready_at = now() - interval '29 minutes' where id = $1`, [r.rental_id]);
  await db.call(renter, 'end_rental', { p_rental: r.rental_id });
  return r.rental_id;
}

test.before(async () => {
  db = await HubDb.open();
});

test.after(async () => {
  await db.close();
});

test('the free 200 credits come only after the Terms are agreed', async () => {
  const uid = await signUp('terms-later', { terms: false });
  assert.equal(await credits(uid), 0);
  const p = await db.call(uid, 'ensure_profile', { p_pc_code: pcCode('terms-later') });
  assert.deepEqual([p.gift.given, p.gift.note], [false, 'terms']);
  assert.match(p.gift.text, /Agree to the Terms/);
  const after = await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  assert.deepEqual([after.credits_micro, after.gift.given, after.gift.note, after.gift.text], [200 * CREDIT, true, null, null]);
  await db.call(uid, 'accept_terms', { p_version: '0.1.1', p_age_group: 'adult' });
  assert.equal(await credits(uid), 200 * CREDIT, 'still only once');
});

test('at most 3 free gifts per internet address in 24 hours (IPv6: per /64); local addresses are not counted', async () => {
  const a = await signUp('ip-a', { ip: '203.0.113.7' });
  const b = await signUp('ip-b', { ip: '203.0.113.7' });
  const c = await signUp('ip-c', { ip: '203.0.113.7' });
  // The app can't fake it: only the last x-forwarded-for entry (added by the proxy) counts.
  const d = await signUp('ip-d', { ip: '198.51.100.1, 203.0.113.7' });
  assert.deepEqual(await Promise.all([a, b, c, d].map(credits)), [200 * CREDIT, 200 * CREDIT, 200 * CREDIT, 0]);
  const pd = await db.call(d, 'ensure_profile', { p_pc_code: pcCode('ip-d') }, from('203.0.113.7'));
  assert.deepEqual([pd.gift.given, pd.gift.note], [false, 'ip_used']);
  assert.match(pd.gift.text, /internet connection today/);
  assert.equal(await credits(await signUp('ip-e', { ip: '203.0.113.8' })), 200 * CREDIT, 'another address is fine');

  // The next day it comes by itself when the app opens.
  await db.query(`update ip_gifts set given_at = given_at - interval '25 hours' where ip = '203.0.113.7'`);
  assert.equal((await db.call(d, 'ensure_profile', { p_pc_code: pcCode('ip-d') }, from('203.0.113.7'))).credits_micro, 200 * CREDIT);

  const v6 = [];
  for (const [i, ip] of ['2001:db8:1:2::a', '2001:db8:1:2:ffff::b', '2001:db8:1:2::c', '2001:db8:1:2::d'].entries()) {
    v6.push(await signUp(`ip6-${i}`, { ip }));
  }
  assert.deepEqual(await Promise.all(v6.map(credits)), [200 * CREDIT, 200 * CREDIT, 200 * CREDIT, 0], 'one home network counts once');
  assert.equal(await credits(await signUp('ip6-other', { ip: '2001:db8:1:3::a' })), 200 * CREDIT);

  const local = [];
  for (const i of [1, 2, 3, 4]) local.push(await signUp(`ip-local-${i}`, { ip: '192.168.1.20' }));
  assert.deepEqual(await Promise.all(local.map(credits)), [200 * CREDIT, 200 * CREDIT, 200 * CREDIT, 200 * CREDIT]);
  assert.equal((await db.query(`select count(*)::int as n from ip_gifts where host(ip) = '192.168.1.20'`)).rows[0].n, 0);
});

test('free credits from the same IPv6 network link two accounts; the same IPv4 address only counts for the Trust Score', async () => {
  // IPv4: a phone company or a school can put thousands of strangers behind one address, so they still see and rent
  // each other's shares; IPv6 /64: one home network, so the same person or family.
  const host4 = await signUp('link4-host', { ip: '203.0.113.50' });
  const peer4 = await signUp('link4-peer', { ip: '203.0.113.50' });
  const host6 = await signUp('link6-host', { ip: '2001:db8:50:1::a' });
  const peer6 = await signUp('link6-peer', { ip: '2001:db8:50:1::b' });
  const stranger = await signUp('link-stranger', { ip: '203.0.113.51' });
  const hostPc = await signUp('linkpc-host', { pc: 'link-shared-pc' });
  const sibling = await signUp('linkpc-sibling', { pc: 'link-shared-pc' }); // the same PC: no free 200, but linked
  for (const u of [host4, peer4, host6, peer6, stranger, hostPc, sibling]) await oldAccount(u);
  await db.query('update profiles set credits_micro = $2 where id = $1', [sibling, 100 * CREDIT]);
  const offer4 = await share(host4, await device(host4, 'link4-host-pc'));
  const offer6 = await share(host6, await device(host6, 'link6-host-pc'));
  const offerPc = await share(hostPc, await device(hostPc, 'linkpc-host-pc'));
  const sees = async (uid, offer) => (await db.call(uid, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 }))
    .some((o) => o.offer_id === offer.id);
  const rent = (uid, dev, offer) => db.call(uid, 'create_rental', { p_offer: offer.id, p_renter_device: dev, p_spec: SPEC, p_backup: false, p_agreed_rules: '1' });

  // IPv4: renting works, but neither side gets Trust Score from it, and the owner still sees it in the cheat report.
  assert.equal(await sees(peer4, offer4), true);
  const r4 = await servedRental(peer4, await device(peer4, 'link4-peer-pc'), offer4.id);
  assert.deepEqual([(await profile(host4)).trust_minipc, (await profile(peer4)).trust_renter], [0, 0]);
  const flags = await db.query(`select details from public.admin_credit_cheat_report(7) where kind = 'linked_rental' and rental_id = $1`, [r4]);
  assert.deepEqual(flags.rows.map((x) => x.details.link), ['ip4']);

  // IPv6 home network: linked, with its own simple message.
  assert.equal(await sees(peer6, offer6), false);
  assert.equal(await sees(stranger, offer6), true);
  const peer6Dev = await device(peer6, 'link6-peer-pc');
  await assert.rejects(rent(peer6, peer6Dev, offer6), (e) => e.message === "You can't rent from your own account.");
  // The same PC or phone keeps its message.
  assert.equal(await sees(sibling, offerPc), false);
  await assert.rejects(rent(sibling, await device(sibling, 'linkpc-sibling-pc'), offerPc),
    /You cannot rent from an account that uses the same computer or phone as you\./);

  // More than 30 days since one of the gifts: not linked any more.
  await db.query(`update ip_gifts set given_at = now() - interval '31 days' where user_id = $1`, [peer6]);
  assert.equal(await sees(peer6, offer6), true);
});
test('only real use counts as a day of use: opening the app, syncing or looking at the account do not', async () => {
  const uid = await signUp('use-days', { ip: '203.0.113.90' });
  const dev = await device(uid, 'use-days-pc');
  for (let i = 0; i < 3; i++) {
    await db.query('update profiles set last_use_day = current_date - 1 - $2::int where id = $1', [uid, i]);
    await db.call(uid, 'ensure_profile', { p_pc_code: pcCode('use-days') });
    await db.call(uid, 'device_sync', { p_device: dev });
    await db.call(uid, 'account_overview');
  }
  assert.equal((await profile(uid)).use_days, 0);
  const p = await db.call(uid, 'ensure_profile', { p_pc_code: pcCode('use-days') });
  assert.deepEqual([p.use_days, p.new_account], [0, true]);
  // Earning, spending and ads do count (once a day).
  await db.query(`insert into ledger (user_id, delta_micro, reason) values ($1, 1, 'earn'), ($1, -1, 'rent')`, [uid]);
  assert.equal((await profile(uid)).use_days, 1);
  await db.query('update profiles set last_use_day = current_date - 1 where id = $1', [uid]);
  await db.query(`insert into ledger (user_id, delta_micro, reason) values ($1, 1, 'ad_reward')`, [uid]);
  assert.equal((await profile(uid)).use_days, 2);
});

test('Trust Score only grows from someone else: not linked, 7+ days old, once per renter and host in 7 days', async () => {
  const host = await signUp('fair-host', { ip: '203.0.113.120' });
  const hostDev = await device(host, 'fair-host-pc');
  const offer = await share(host, hostDev);
  await oldAccount(host);
  const trust = async (uid, col) => (await profile(uid))[col];

  // A brand-new renter account: no points for either side.
  const fresh = await signUp('fair-fresh', { ip: '203.0.113.121' });
  await db.query('update profiles set use_days = 7, credits_micro = $2 where id = $1', [fresh, 100 * CREDIT]);
  await servedRental(fresh, await device(fresh, 'fair-fresh-pc'), offer.id);
  assert.equal(await trust(host, 'trust_minipc'), 0, 'renter account younger than 7 days');
  assert.equal(await trust(fresh, 'trust_renter'), 1, 'the host account is old enough');

  // An old account from someone else: +1 each, but only once per pair in 7 days.
  const renter = await signUp('fair-renter', { ip: '203.0.113.122' });
  await oldAccount(renter);
  const renterDev = await device(renter, 'fair-renter-pc');
  await servedRental(renter, renterDev, offer.id);
  assert.deepEqual([await trust(host, 'trust_minipc'), await trust(renter, 'trust_renter')], [1, 1]);
  await servedRental(renter, renterDev, offer.id);
  assert.deepEqual([await trust(host, 'trust_minipc'), await trust(renter, 'trust_renter')], [1, 1], 'same pair within 7 days');
  await db.query(`update trust_events set created_at = created_at - interval '8 days' where user_id in ($1, $2)`, [host, renter]);
  await servedRental(renter, renterDev, offer.id);
  assert.deepEqual([await trust(host, 'trust_minipc'), await trust(renter, 'trust_renter')], [2, 2], 'again after 7 days');

  // A renter that got its free 200 from the host's IPv4 address gives and gets no points (it may still rent: strangers
  // share phone company addresses), and the check holds for rentals made before that.
  const sneaky = await signUp('fair-sneaky', { ip: '203.0.113.123' });
  await oldAccount(sneaky);
  const sneakyDev = await device(sneaky, 'fair-sneaky-pc');
  const r = await db.call(sneaky, 'create_rental', { p_offer: offer.id, p_renter_device: sneakyDev, p_spec: SPEC, p_backup: false, p_agreed_rules: '1' });
  await db.query(`update ip_gifts set ip = '203.0.113.120' where user_id = $1`, [sneaky]);
  await db.query(`update rentals set started_at = now() - interval '30 minutes', ready_at = now() - interval '29 minutes' where id = $1`, [r.rental_id]);
  await db.call(sneaky, 'end_rental', { p_rental: r.rental_id });
  assert.deepEqual([await trust(host, 'trust_minipc'), await trust(sneaky, 'trust_renter')], [2, 0]);
});

test('usernames: no FastCompute or staff words anywhere; host, renter, mod, team and help only as a word', async () => {
  const uid = await signUp('names');
  const set = (name) => db.call(uid, 'set_public_name', { p_name: name });
  for (const bad of ['The_Supp0rt', 'xX_ADMIN_Xx', 'official_kid', 'St4ff', 's_t_a_f_f', 'M0derat0r', 'Fast_C0mpute', 'Ad_m1n',
    'Host_Dev', 'team_fc', 'mod', 'Mod_Bob', 'bob_mod', 'my_mod_name', 'H3lp_Desk', 'He1p', 'super_h0st', 'r3nter_1',
    'TeamRocket', 'mod7', 'HostA7F3']) {
    await assert.rejects(set(bad), /Please pick a different username\./, bad);
  }
  for (const ok of ['ghost', 'steam', 'model', 'Modern_Art', 'hostel_life', 'Hana_Hosts', 'Rex_Rents', 'Gamer_77']) {
    await db.query('delete from public_name_log where user_id = $1', [uid]); // (not the 5-an-hour limit)
    assert.equal((await set(ok)).public_name, ok, ok);
  }
});
