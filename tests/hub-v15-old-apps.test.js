'use strict';
// v15 hub: app versions older than hub_meta.active_min_app are view only (they can't rent or share, everything else
// works), and graphics cards on Windows 11 Pro-class PCs pay a lower platform fee (hub_meta.gpu_pro_fee).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');

const CREDIT = 1_000_000;
const SPEC = { cores: 2, ram_gb: 1, disk_gb: 1 };
const NEW = { 'x-fastcompute-version': '0.0.2.1' };
const OLD = { 'x-fastcompute-version': '0.0.2.0' };
let db;

// A person whose account is not new any more (credits count at once), using the app version in headers.
async function user(name, headers = NEW) {
  const uid = await db.upsertUser({ provider: 'dev', sub: `oldapps-${name}`, email: `oldapps-${name}@local.test`, meta: { full_name: name } });
  const pc = crypto.createHash('sha256').update(`oldapps-pc:${name}`).digest('hex');
  await db.call(uid, 'ensure_profile', { p_pc_code: pc }, headers);
  await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' }, headers);
  await db.query(`update profiles set use_days = 7, created_at = now() - interval '8 days' where id = $1`, [uid]);
  return uid;
}

async function device(uid, name, headers = NEW, info = { accel: 'tcg' }) {
  const d = await db.call(uid, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: info }, headers);
  await db.call(uid, 'device_sync', { p_device: d.id }, headers);
  return d.id;
}

const shareArgs = (dev, extra = {}) => ({
  p_device: dev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_prices: {},
  p_internet: true, p_agreed_host: '1', ...extra,
});
const rentArgs = (offerId, dev, extra = {}) => ({ p_offer: offerId, p_renter_device: dev, p_spec: SPEC, p_backup: false, p_agreed_rules: '1', ...extra });
const listed = async (uid, offerId) => (await db.call(uid, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 }))
  .some((o) => o.offer_id === offerId);
const state = async (rentalId) => (await db.query('select state from rentals where id = $1', [rentalId])).rows[0].state;
const credits = async (uid) => Number((await db.query('select credits_micro from profiles where id = $1', [uid])).rows[0].credits_micro);
// AdMob's verified callback (the admob-ssv Edge Function calls this with the service key; it sends no app version)
const ssvStatus = async (tx, uid) => (await db.query(`select ssv_ad_reward($1, $2, 'unit-1') as j`, [tx, uid])).rows[0].j.status;

const tooOld = (e) => {
  assert.equal(e.message, "This version of FastCompute (V0.0.2.0) can't rent or share any more. Please update to V0.0.2.1 to rent and share again.");
  assert.equal(e.hint, 'too_old_to_rent_share');
  return true;
};

test.before(async () => {
  db = await HubDb.open();
});

test.after(async () => {
  await db.close();
});

// Sets hub_meta columns for one test (tests never rely on the Release block's values) and puts them back after it.
// Call it once per test with every column the test changes; later changes in that test are plain updates.
async function setMeta(t, values) {
  const cols = Object.keys(values);
  const { rows: [m] } = await db.query(`select ${cols.join(', ')} from hub_meta where id = 1`);
  const set = (v) => db.query(`update hub_meta set ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')} where id = 1`, cols.map((c) => v[c]));
  await set(values);
  t.after(() => set(m));
}

test('hub_info says active_min (min while active_min_app is not set) and the fees', async (t) => {
  await setMeta(t, { active_min_app: null, gpu_pro_fee: null });
  let info = await db.call(null, 'hub_info');
  assert.equal(info.active_min, info.min);
  assert.deepEqual(info.fees, { platform: 0.5, gpu_pro: null });
  await db.query(`update hub_meta set active_min_app = '0.0.2.1', gpu_pro_fee = 0.4 where id = 1`);
  info = await db.call(null, 'hub_info');
  assert.equal(info.active_min, '0.0.2.1');
  assert.deepEqual(info.fees, { platform: 0.5, gpu_pro: 0.4 });
  await assert.rejects(db.query(`update hub_meta set active_min_app = 'V0.0.2' where id = 1`), /check constraint/);
  await assert.rejects(db.query('update hub_meta set gpu_pro_fee = 0.6 where id = 1'), /check constraint/);
});

test('apps older than active_min_app are view only: no new rentals or shares, everything else (and running rentals) works', async (t) => {
  await setMeta(t, { latest_app: '0.0.2.1', active_min_app: null });
  // Before the switch: hosts and renters on V0.0.2.0 and V0.0.2.1, with rentals running both ways.
  const oldHost = await user('old-host', OLD);
  const oldHostDev = await device(oldHost, 'old-host-pc', OLD);
  const oldOffer = await db.call(oldHost, 'upsert_offer', shareArgs(oldHostDev, { p_accept_cash_hours: true }), OLD);
  const newHost = await user('new-host');
  const newHostDev = await device(newHost, 'new-host-pc');
  const newOffer = await db.call(newHost, 'upsert_offer', shareArgs(newHostDev));
  const oldRenter = await user('old-renter', OLD);
  const oldRenterDev = await device(oldRenter, 'old-renter-pc', OLD);
  const newRenter = await user('new-renter');
  const newRenterDev = await device(newRenter, 'new-renter-pc');
  const asker = await user('asker');
  const askerDev = await device(asker, 'asker-pc');
  await db.query('update profiles set cash_hours_milli = 2000 where id = $1', [asker]);
  const fromNewHost = await db.call(oldRenter, 'create_rental', rentArgs(newOffer.id, oldRenterDev), OLD);
  const fromOldHost = await db.call(newRenter, 'create_rental', rentArgs(oldOffer.id, newRenterDev));
  const request = await db.call(asker, 'create_rental', rentArgs(oldOffer.id, askerDev, { p_pay_with: 'cash_hours' }));
  assert.equal(request.state, 'requested');

  await db.query(`update hub_meta set active_min_app = '0.0.2.1' where id = 1`);

  // View only: signing in, the wallet, the credit history and syncing still work (not out of support).
  assert.equal((await db.call(oldRenter, 'ensure_profile', {}, OLD)).id, oldRenter);
  assert.ok(await db.call(oldRenter, 'account_overview', {}, OLD));
  assert.ok(Array.isArray(await db.call(oldRenter, 'list_ledger', { p_limit: 5 }, OLD)));
  await db.call(oldHost, 'device_sync', { p_device: oldHostDev }, OLD);
  assert.equal((await db.call(null, 'hub_info', {}, OLD)).active_min, '0.0.2.1');

  // No new rentals (renter) and no new shares or rentals (host).
  await assert.rejects(db.call(oldRenter, 'create_rental', rentArgs(newOffer.id, oldRenterDev), OLD), tooOld);
  await assert.rejects(db.call(oldHost, 'upsert_offer', shareArgs(oldHostDev), OLD), tooOld);
  await assert.rejects(db.call(oldHost, 'answer_rental_request', { p_rental: request.rental_id, p_accept: true }, OLD), tooOld);
  // A too-old host's share is not listed and can't be rented, even by an up-to-date renter.
  assert.equal(await listed(newRenter, oldOffer.id), false);
  assert.equal(await listed(newRenter, newOffer.id), true);
  const other = await user('other-renter');
  await assert.rejects(db.call(other, 'create_rental', rentArgs(oldOffer.id, await device(other, 'other-pc')), NEW),
    /that offer is not available any more/);

  // Rentals already running go on and end normally, both ways; saying no and turning a share off always work.
  for (const [r, host, dev, headers] of [[fromNewHost, newHost, newHostDev, NEW], [fromOldHost, oldHost, oldHostDev, OLD]]) {
    await db.query(`update rentals set last_report = now() - interval '60 seconds' where id = $1`, [r.rental_id]);
    await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: dev, p_usage: { cpu_core_s: 60 } }, headers);
  }
  await db.call(oldRenter, 'end_rental', { p_rental: fromNewHost.rental_id }, OLD);
  await db.call(newRenter, 'end_rental', { p_rental: fromOldHost.rental_id });
  assert.deepEqual([await state(fromNewHost.rental_id), await state(fromOldHost.rental_id)], ['ended', 'ended']);
  assert.equal((await db.call(oldHost, 'answer_rental_request', { p_rental: request.rental_id, p_accept: false }, OLD)).state, 'denied');
  assert.equal((await db.call(oldHost, 'upsert_offer', shareArgs(oldHostDev, { p_active: false }), OLD)).active, false);

  // After updating, the same accounts rent and share again.
  await db.call(oldHost, 'device_sync', { p_device: oldHostDev }, NEW);
  assert.equal((await db.call(oldHost, 'upsert_offer', shareArgs(oldHostDev), NEW)).active, true);
  assert.equal(await listed(newRenter, oldOffer.id), true);
  const again = await db.call(oldRenter, 'create_rental', rentArgs(newOffer.id, oldRenterDev), NEW);
  assert.equal(again.state, 'starting');
});

test('release values (min 0.0.1.7, active_min 0.0.2.0, gpu_pro 0.4): V0.0.1.9 is view only, V0.0.2.0/V0.0.2.1 work, V0.0.1.6 is out of support', async (t) => {
  const ver = (v) => ({ 'x-fastcompute-version': v });
  const [V016, V019, V020, V021] = ['0.0.1.6', '0.0.1.9', '0.0.2.0', '0.0.2.1'].map(ver);
  const tooOld019 = (e) => {
    assert.equal(e.hint, 'too_old_to_rent_share');
    assert.equal(e.message, "This version of FastCompute (V0.0.1.9) can't rent or share any more. Please update to V0.0.2.1 to rent and share again.");
    return true;
  };
  const { rows: [m] } = await db.query('select latest_app, min_app, active_min_app, gpu_pro_fee, ads_ssv from hub_meta where id = 1');
  t.after(() => db.query('update hub_meta set latest_app = $1, min_app = $2, active_min_app = $3, gpu_pro_fee = $4, ads_ssv = $5 where id = 1',
    [m.latest_app, m.min_app, m.active_min_app, m.gpu_pro_fee, m.ads_ssv]));
  const tooOldAds = (e) => {
    assert.equal(e.hint, 'too_old_to_rent_share');
    assert.equal(e.message, "This version of FastCompute (V0.0.1.9) can't rent, share or earn credits from ads any more. Please update to V0.0.2.1 to use them again.");
    return true;
  };

  // Before the switch (every version from 0.0.1.7 could share): a V0.0.1.9 host shares and gets a Bonus-hours request.
  await db.query(`update hub_meta set latest_app = '0.0.2.1', min_app = '0.0.1.7', active_min_app = null, gpu_pro_fee = 0.4, ads_ssv = false where id = 1`);
  const shareCash = (dev) => shareArgs(dev, { p_accept_cash_hours: true });
  const oldHost = await user('rel-host-019', V019);
  const oldHostDev = await device(oldHost, 'rel-host-019-pc', V019);
  const oldOffer = await db.call(oldHost, 'upsert_offer', shareCash(oldHostDev), V019);
  const asker = await user('rel-asker', V021);
  await db.query('update profiles set cash_hours_milli = 2000 where id = $1', [asker]);
  const askerDev = await device(asker, 'rel-asker-pc', V021);
  const oldRequest = await db.call(asker, 'create_rental', rentArgs(oldOffer.id, askerDev, { p_pay_with: 'cash_hours' }), V021);
  assert.equal(oldRequest.state, 'requested');

  await db.query(`update hub_meta set active_min_app = '0.0.2.0' where id = 1`);
  const info = await db.call(null, 'hub_info');
  assert.deepEqual([info.latest, info.min, info.active_min, info.fees], ['0.0.2.1', '0.0.1.7', '0.0.2.0', { platform: 0.5, gpu_pro: 0.4 }]);

  // V0.0.1.6 is below min_app: out of support (the update popup), as before.
  await assert.rejects(db.call(asker, 'ensure_profile', {}, V016), (e) => e.hint === 'out_of_support' && /\(V0\.0\.1\.6\) is out of support/.test(e.message));

  // V0.0.1.9: a new person signs in, agrees to the Terms, sees the profile, wallet, credit history and inbox...
  const viewer = await db.upsertUser({ provider: 'dev', sub: 'oldapps-rel-viewer', email: 'oldapps-rel-viewer@local.test', meta: { full_name: 'viewer' } });
  assert.equal((await db.call(viewer, 'ensure_profile', {}, V019)).id, viewer);
  assert.equal((await db.call(viewer, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' }, V019)).terms_version, '0.1.0');
  assert.ok((await db.call(viewer, 'account_overview', {}, V019)).profile);
  assert.ok(Array.isArray(await db.call(viewer, 'list_ledger', { p_limit: 5 }, V019)));
  const viewerDev = await device(viewer, 'rel-viewer-pc', V019);
  await db.query(`insert into inbox (user_id, kind, payload) values ($1, 'test_note', '{}'::jsonb)`, [viewer]);
  const sync = await db.call(viewer, 'device_sync', { p_device: viewerDev }, V019);
  assert.deepEqual([sync.profile.id, sync.inbox.some((i) => i.kind === 'test_note')], [viewer, true]);
  // ...but can't earn from ads: its own ad calls say why, and AdMob's callback for it pays nothing.
  for (const fn of ['ad_status', 'claim_ad_reward', 'ad_keep_going']) {
    await assert.rejects(db.call(viewer, fn, {}, { ...V019, 'x-forwarded-for': '203.0.113.60' }), tooOldAds, fn);
  }
  const viewerCredits = await credits(viewer);
  assert.equal(await ssvStatus('rel-tx-1', viewer), 'too_old');
  assert.equal(await credits(viewer), viewerCredits);
  // V0.0.2.0 and V0.0.2.1 earn from ads as before (the app's claim, and AdMob's callback after ad_status).
  const earner = await user('rel-earner', V020);
  const at = { ...V020, 'x-forwarded-for': '203.0.113.61' };
  assert.equal((await db.call(earner, 'ad_status', {}, at)).status, 'allowed');
  const paid = await db.call(earner, 'claim_ad_reward', {}, at);
  assert.deepEqual([paid.status, paid.ok], ['allowed', true]);
  assert.ok((await db.call(earner, 'ad_keep_going', {}, at)).status);
  const earner2 = await user('rel-earner-ssv', V021);
  await db.call(earner2, 'ad_status', {}, { ...V021, 'x-forwarded-for': '203.0.113.62' });
  assert.equal(await ssvStatus('rel-tx-2', earner2), 'allowed');
  // ...but can't share, rent, or take a rental (the V0.0.1.9 host), and its share is gone from the Rent page.
  const hosts = {};
  for (const [name, v] of [['020', V020], ['021', V021]]) {
    const uid = await user(`rel-host-${name}`, v);
    const dev = await device(uid, `rel-host-${name}-pc`, v);
    hosts[name] = { uid, dev, v, offer: await db.call(uid, 'upsert_offer', shareCash(dev), v) };  // V0.0.2.0 and V0.0.2.1 share
  }
  await assert.rejects(db.call(viewer, 'upsert_offer', shareArgs(viewerDev), V019), tooOld019);
  await assert.rejects(db.call(viewer, 'create_rental', rentArgs(hosts['021'].offer.id, viewerDev), V019), tooOld019);
  await assert.rejects(db.call(oldHost, 'upsert_offer', shareCash(oldHostDev), V019), tooOld019, 'no refreshing an old share');
  await assert.rejects(db.call(oldHost, 'answer_rental_request', { p_rental: oldRequest.rental_id, p_accept: true }, V019), tooOld019);
  assert.equal((await db.call(oldHost, 'answer_rental_request', { p_rental: oldRequest.rental_id, p_accept: false }, V019)).state, 'denied');
  const list = (await db.call(asker, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 }, V021)).map((o) => o.offer_id);
  assert.deepEqual([list.includes(oldOffer.id), list.includes(hosts['020'].offer.id), list.includes(hosts['021'].offer.id)], [false, true, true]);

  // V0.0.2.0 and V0.0.2.1 rent from each other, and their hosts take Bonus-hours requests.
  for (const [renterV, hostName] of [[V020, '021'], [V021, '020']]) {
    const h = hosts[hostName];
    const renter = await user(`rel-renter-${hostName}`, renterV);
    const dev = await device(renter, `rel-renter-${hostName}-pc`, renterV);
    assert.equal((await db.call(renter, 'create_rental', rentArgs(h.offer.id, dev), renterV)).state, 'starting');
    const cash = await user(`rel-cash-${hostName}`, renterV);
    await db.query('update profiles set cash_hours_milli = 2000 where id = $1', [cash]);
    const req = await db.call(cash, 'create_rental', rentArgs(h.offer.id, await device(cash, `rel-cash-${hostName}-pc`, renterV), { p_pay_with: 'cash_hours' }), renterV);
    assert.equal((await db.call(h.uid, 'answer_rental_request', { p_rental: req.rental_id, p_accept: true }, h.v)).state, 'starting');
  }
});

test('ads: the 24-hour limits hold for every app version; AdMob callbacks need the version and address ad_status said', async (t) => {
  await setMeta(t, { min_app: '0.0.1.7', active_min_app: null, ads_ssv: false });
  // A V0.0.1.7 app (old rules: 35 in 3 hours) with 48 ads in the last 24 hours, only 7 of them in the last 3 hours.
  const ip = '203.0.113.77';
  const V017 = { 'x-fastcompute-version': '0.0.1.7', 'x-forwarded-for': ip };
  const old = await user('ads-day-017', V017);
  await db.query(`insert into ad_claims (user_id, ip, created_at)
                  select $1, $2::inet, now() - make_interval(mins => 25 * i) from generate_series(1, 48) i`, [old, ip]);
  const r = await db.call(old, 'claim_ad_reward', {}, V017);
  assert.deepEqual([r.status, r.ok, r.day_limit], ['limit_reached', false, 48]);
  assert.equal(await ssvStatus('day-tx-1', old), 'limit_reached', 'AdMob callbacks too');
  // ...and 96 per internet address for old versions as well (two other accounts used it up).
  const ip2 = '203.0.113.79';
  for (const name of ['ads-day-a', 'ads-day-b']) {
    const other = await user(name);
    await db.query(`insert into ad_claims (user_id, ip, created_at)
                    select $1, $2::inet, now() - make_interval(mins => 25 * i) from generate_series(1, 48) i`, [other, ip2]);
  }
  const third = await user('ads-day-c', { 'x-fastcompute-version': '0.0.1.7', 'x-forwarded-for': ip2 });
  const r2 = await db.call(third, 'claim_ad_reward', {}, { 'x-fastcompute-version': '0.0.1.7', 'x-forwarded-for': ip2 });
  assert.deepEqual([r2.status, /internet connection/.test(r2.notice)], ['limit_reached', true]);

  // AdMob callbacks send no version: nothing for an account that never asked ad_status (no old rules by default),
  // nothing while its address is unknown, and its version never goes back to an older one.
  assert.equal(await ssvStatus('day-tx-2', await user('ads-silent')), 'too_old');
  const u = await user('ads-ssv-ip');
  await db.call(u, 'ad_status', {}, { 'x-fastcompute-version': '0.0.2.1' });
  assert.equal(await ssvStatus('day-tx-3', u), 'no_ip');
  await db.call(u, 'ad_status', {}, { 'x-fastcompute-version': '0.0.2.0', 'x-forwarded-for': '203.0.113.80' });
  assert.equal((await db.query('select ad_app from profiles where id = $1', [u])).rows[0].ad_app, '0.0.2.1');
  const before = await credits(u);
  assert.equal(await ssvStatus('day-tx-4', u), 'allowed');
  assert.equal(await credits(u), before + 50 * CREDIT);
  const { rows } = await db.query(`select transaction_id, status from ad_ssv_rewards where transaction_id like 'day-tx-%' order by 1`);
  assert.deepEqual(rows.map((x) => `${x.transaction_id}:${x.status}`), ['day-tx-1:limit_reached', 'day-tx-2:too_old', 'day-tx-3:no_ip', 'day-tx-4:allowed']);
});
test('graphics cards on Windows 11 Pro-class PCs pay hub_meta.gpu_pro_fee; everything else the normal fee', async (t) => {
  await setMeta(t, { gpu_pro_fee: null, active_min_app: '0.0.2.0' });
  const win = async (edition, build) => (await db.query('select public._win11_pro($1::jsonb) as ok',
    [JSON.stringify({ windows_edition: edition, windows_build: build })])).rows[0].ok;
  for (const e of ['Professional', 'ProfessionalWorkstation', 'ProfessionalEducation', 'ProfessionalN', 'Enterprise', 'EnterpriseS',
    'IoTEnterprise', 'IoTEnterpriseS', 'Education']) {
    assert.equal(await win(e, '22000'), true, e);
  }
  for (const [e, b] of [['Core', '26100'], ['CoreSingleLanguage', '26100'], ['Professional', '19045'], ['ServerStandard', '26100'],
    ['Professional ', '26100'], ['Pro;fessional', '26100'], ['Professional', '22000.1'], [`Professional${'x'.repeat(30)}`, '26100'],
    [null, '26100'], ['Professional', null], ['Professional', '99999999999']]) {
    assert.equal(await win(e, b), false, `${e} ${b}`);
  }

  const pro = { accel: 'tcg', gpu_name: 'Test GPU', windows_edition: 'Professional', windows_build: '26100' };
  const host = await user('gpu-pro-host');
  const hostDev = await device(host, 'gpu-pro-pc', NEW, pro);
  // 60 credits per GPU minute: 1 credit per GPU second
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 60 * CREDIT }, p_internet: true, p_agreed_host: '1',
  });
  // (a renter app before V0.0.2.1: its GPU time counts while it is open, see report_usage)
  const renter = await user('gpu-pro-renter', OLD);
  const renterDev = await device(renter, 'gpu-pro-rpc', OLD);
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: {}, p_backup: false }, OLD);
  const hostKeeps = async () => {
    await db.query(`update rentals set last_report = now() - interval '60 seconds' where id = $1`, [r.rental_id]);
    await db.query('update devices set last_seen = now() where id = $1', [renterDev]);
    const before = await credits(renter);
    const rep = await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { gpu_s: 30 } });
    const charged = before - await credits(renter);
    assert.ok(charged > 0, `charged ${charged}`);
    return Math.round((rep.earned_micro / charged) * 1000) / 1000;
  };
  const fee = async (kind) => Number((await db.query('select public._fee_for($1, $2) as f', [kind, hostDev])).rows[0].f);

  assert.equal(await hostKeeps(), 0.5, 'gpu_pro_fee not set: the normal fee');
  await db.query('update hub_meta set gpu_pro_fee = 0.4 where id = 1');
  assert.equal(await hostKeeps(), 0.6, 'Windows 11 Pro: the host keeps 60%');
  assert.deepEqual([await fee('gpu'), await fee('minipc'), await fee('storage')], [0.4, 0.5, 0.5], 'only graphics cards');
  await db.query(`update devices set info = info || '{"windows_edition":"Core"}'::jsonb where id = $1`, [hostDev]);
  assert.equal(await hostKeeps(), 0.5, 'Windows 11 Home: the normal fee');
  await db.query(`update devices set info = info || '{"windows_edition":"Professional","windows_build":"19045"}'::jsonb where id = $1`, [hostDev]);
  assert.equal(await hostKeeps(), 0.5, 'Windows 10 Pro: the normal fee');
});
