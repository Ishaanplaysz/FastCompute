'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { HubDb } = require('../hub-local/db');
const { Engine } = require('../engine/engine');
const { RenterRole } = require('../engine/roles/renter');
const legal = require('../engine/legal');

const MAIN = { slots: 1 };
const EXTRA = { slots: 1, gpu_unit: 'a0123456789abcdef', gpu_name: 'Intel Arc A770' };
const INFO = { gpu_name: 'NVIDIA RTX 4070', blender: 'CUDA', gpu_units: [EXTRA.gpu_unit] };
const PREVIOUS = { 'x-fastcompute-version': '0.0.2.1' };
let db;
// V0.0.2.1 is view only since V0.0.3.0. Here it may rent and share again, so its answers stay checked.
const allowPreviousApp = () => db.query(`update hub_meta set active_min_app = '0.0.2.1' where id = 1`);

test.before(async () => { db = await HubDb.open(); await allowPreviousApp(); });
test.after(async () => { await db?.close(); });

async function device(name, info = {}) {
  const uid = await db.upsertUser({ provider: 'dev', sub: name, email: `${name}@local.test` });
  await db.call(uid, 'ensure_profile', { p_pc_code: crypto.randomBytes(32).toString('hex') });
  await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  const dev = await db.call(uid, 'register_device', {
    p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: info,
  });
  return { uid, ...dev };
}

const sync = (dev, info) => db.call(dev.uid, 'device_sync', { p_device: dev.id, p_info: info });
const share = (host, cap, active = true, kind = 'gpu') => db.call(host.uid, 'upsert_offer', {
  p_device: host.id, p_kind: kind, p_active: active, p_cap: cap, p_prices: kind === 'gpu' ? { gpu_min: 600_000 } : {},
  p_internet: true, p_agreed_host: '1',
});
const rent = (renter, offer, p_spec = {}, headers) => db.call(renter.uid, 'create_rental', {
  p_offer: offer.id, p_renter_device: renter.id, p_spec, p_backup: false,
}, headers);
const listed = async (renter, host, headers) => (await db.call(renter.uid, 'list_offers', { p_kind: 'gpu', p_limit: 50 }, headers))
  .filter((o) => o.host === host.alias);

function assertNoPacing(...responses) {
  for (const response of responses) {
    assert.doesNotMatch(JSON.stringify(response), /"(gpu_time|gpu_time_pct|expected_gpu_time_pct)":/);
  }
}

async function billJob(host, renter, lease, seconds, extra = {}) {
  const p_rental = lease.rental_id;
  await db.query("update rentals set last_report = now() - interval '1 minute' where id = $1", [p_rental]);
  await db.call(renter.uid, 'report_gpu_use', { p_rental, p_gpu_s: seconds });
  return db.call(host.uid, 'report_usage', { p_device: host.id, p_rental, p_usage: { gpu_s: seconds, ...extra } });
}

// A renter's app with the real RPCs, sync, inbox, GPU reservation and renderer state, but no listeners or hardware.
async function renterApp(t, u) {
  const root = path.join(process.cwd(), `.gpu-test-${crypto.randomUUID()}`);
  const e = new Engine({ config: { root, fakeVm: true, transport: 'tcp' } });
  const role = new RenterRole(e);
  e.renterRole = role;
  t.after(async () => {
    e.setUsersOnline(null);
    await role.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  e.machine = { cores: 2, ramGb: 4 };
  e.profile.loadSettings(e.machine);
  e.profile.secretKey = crypto.randomBytes(32);
  e.identity = { deviceId: u.id, device: { public: 'renter' } };
  e.user = { id: u.uid };
  e.hub = { mode: 'local', ready: true, rpc: (fn, args) => db.call(u.uid, fn, args) };
  e.hubInfo = await e.hub.rpc('hub_info');
  e.hostRole = { desktops: {}, onSync() {}, summary: () => ({}), hostingState: () => [] };
  e.relay = { onSync() {}, canAnswer: () => false, p2pOn: () => false };
  e.emitState = () => {};
  e.syncNow = () => {}; // drive sync explicitly
  return e;
}

test('v16: one PC rents two cards at once; only the host gets the adapter key and only the default offers Blender', async () => {
  const host = await device('cards-host', INFO);
  const renter = await device('cards-renter');
  const main = await share(host, MAIN);
  const extra = await share(host, EXTRA);
  assert.notEqual(extra.id, main.id);
  assert.equal((await share(host, MAIN)).id, main.id, 'a legacy upsert still updates the default card');

  const cards = await listed(renter, host);
  assert.equal(cards.length, 2);
  const checkCard = (card, name, blender) => {
    assert.equal(card.gpu_name, name);
    assert.equal(card.blender, blender);
    assert.ok(!JSON.stringify(card).includes(EXTRA.gpu_unit), 'no adapter key anywhere in the renter response');
  };
  checkCard(cards.find((o) => o.offer_id === main.id), INFO.gpu_name, INFO.blender);
  checkCard(cards.find((o) => o.offer_id === extra.id), EXTRA.gpu_name, null);
  const first = await rent(renter, main);
  assert.deepEqual((await listed(renter, host)).map((o) => o.offer_id), [extra.id]);
  const second = await rent(renter, extra);
  checkCard(first, INFO.gpu_name, INFO.blender);
  checkCard(second, EXTRA.gpu_name, null);
  assert.deepEqual(await listed(renter, host), []);

  const { hosting, offers } = await sync(host);
  const hosted = (r) => hosting.find((h) => h.rental_id === r.rental_id);
  assert.equal(hosted(first).offer_id, main.id);
  assert.ok(!hosted(first).gpu_unit);
  assert.equal(hosted(second).offer_id, extra.id);
  assert.equal(hosted(second).gpu_unit, EXTRA.gpu_unit);
  for (const o of [main, extra]) assert.deepEqual(offers.find((x) => x.id === o.id).used, { slots: 1 });

  // Move the report clock instead of sleeping. At 600,000 per minute each second costs 10,000.
  await db.query(`update rentals set last_report = now() - interval '1 minute' where renter = $1`, [renter.uid]);
  for (const [r, seconds] of [[first, 15], [second, 30]]) {
    await db.call(renter.uid, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: seconds });
    await db.call(host.uid, 'report_usage', { p_device: host.id, p_rental: r.rental_id, p_usage: { gpu_s: seconds } });
  }
  const { renting } = await sync(renter);
  const mine = (r) => renting.find((x) => x.rental_id === r.rental_id);
  checkCard(mine(first), INFO.gpu_name, INFO.blender);
  checkCard(mine(second), EXTRA.gpu_name, null);
  assert.deepEqual([mine(first).charged_micro, mine(second).charged_micro], [150_000, 300_000]);
  await db.call(renter.uid, 'end_rental', { p_rental: second.rental_id });
  assert.deepEqual((await listed(renter, host)).map((o) => o.offer_id), [extra.id], 'only the released card is free');
});

test('v16: disabling or losing one adapter removes only its offer, even for renters with a saved ID', async () => {
  const host = await device('toggle-host', INFO);
  const renter = await device('toggle-renter');
  const main = await share(host, MAIN);
  const extra = await share(host, EXTRA);
  const onlyMain = async () => {
    assert.deepEqual((await listed(renter, host)).map((o) => o.offer_id), [main.id]);
    await assert.rejects(rent(renter, extra), /not available|graphics card|gpu/i);
  };
  assert.equal((await share(host, EXTRA, false)).id, extra.id);
  await onlyMain();
  assert.equal((await share(host, EXTRA)).id, extra.id);
  assert.equal((await listed(renter, host)).length, 2);
  await sync(host, { ...INFO, gpu_units: ['affffffffffffffff'] });
  await onlyMain();
  assert.equal((await share(host, EXTRA, false)).active, false, 'a missing card can still be switched off');
  assert.equal((await rent(renter, main)).gpu_name, INFO.gpu_name);
});

test('v16: only GPU shares can use a valid adapter key', async () => {
  const bad = 'a0123456789abcdeF';
  const host = await device('units-host', { ...INFO, gpu_units: [EXTRA.gpu_unit, bad] });
  await assert.rejects(share(host, { ...EXTRA, gpu_unit: bad }), /gpu|graphics card|unit/i);
  for (const [kind, cap] of [['minipc', { cores: 2, ram_gb: 4, disk_gb: 20 }], ['storage', { gb: 10 }]]) {
    const normal = await share(host, cap, true, kind);
    await assert.rejects(share(host, { ...cap, gpu_unit: EXTRA.gpu_unit, gpu_name: EXTRA.gpu_name }, true, kind),
      /gpu|graphics card|unit/i);
    const rows = (await sync(host)).offers.filter((o) => o.kind === kind);
    assert.deepEqual(rows.map((o) => o.id), [normal.id]);
    assert.ok(!rows[0].gpu_unit);
    assert.deepEqual(rows[0].cap, cap);
  }
});

test('v17: a rented PC gets its own host\'s card: tied to that PC, never moved or replaced, and it ends with it', async () => {
  const host = await device('card-pc-host', INFO);
  const other = await device('card-pc-other', INFO);
  const renter = await device('card-pc-renter');
  const cap = { cores: 4, ram_gb: 16, disk_gb: 60 };
  const pcOffer = await share(host, cap, true, 'minipc');
  await share(other, cap, true, 'minipc'); // (a PC that could be the next one when the host leaves)
  const listedPc = async () => (await db.call(renter.uid, 'list_offers', { p_kind: 'minipc', p_limit: 50 })).find((o) => o.host === host.alias);
  assert.ok(!('card' in await listedPc()), 'no graphics card is shared yet');
  await share(host, EXTRA);
  assert.ok(!('card' in await listedPc()), 'only the main card can go into a PC');
  const card = await share(host, MAIN);
  const elsewhere = await share(other, MAIN);
  assert.deepEqual((await listedPc()).card, { offer: card.id, name: INFO.gpu_name, prices: { gpu_min: 600_000 } });

  const pc = (extra) => db.call(renter.uid, 'create_rental', {
    p_offer: pcOffer.id, p_renter_device: renter.id, p_spec: { cores: 1, ram_gb: 4, disk_gb: 10 }, p_backup: false,
    p_agreed_rules: '1', p_edition: 'desktop', ...extra,
  });
  const book = (offer, tie) => db.call(renter.uid, 'create_rental', {
    p_offer: offer.id, p_renter_device: renter.id, p_backup: false, ...tie,
    p_spec: { in_pc: true, auto_replace: true, expected_gpu_name: INFO.gpu_name },
  });
  const end = (r) => db.call(renter.uid, 'end_rental', { p_rental: r.rental_id });
  const receipt = async (r) => (await db.query('select * from rentals where id = $1', [r.rental_id])).rows[0];
  const refused = /can't give you its graphics card/;

  await assert.rejects(book(card, {}), refused, 'a card needs the PC it goes into');
  const server = await db.query("update devices set info = info || '{\"servers\": {}}'::jsonb where id = $1", [host.id]) && await pc({ p_edition: null });
  await assert.rejects(book(card, { p_stop_with_pc: server.rental_id }), refused, 'only Ubuntu Desktop');
  await end(server);

  const first = await pc();
  await assert.rejects(book(elsewhere, { p_stop_with_pc: first.rental_id }), refused, 'the card of another host');
  const mine = await book(card, { p_stop_with_pc: first.rental_id });
  assert.deepEqual([mine.card_pc, mine.stop_with_pc, mine.gpu_root], [first.rental_id, first.rental_id, undefined]);
  assert.ok(!('card_pc' in first));
  const { hosting } = await sync(host);
  const hosted = (r) => hosting.find((h) => h.rental_id === r.rental_id);
  assert.equal(hosted(mine).card_pc, first.rental_id, 'the host hears it from the hub');
  assert.equal(hosted(mine).renter_pubkey, hosted(first).renter_pubkey);
  assert.ok(!('card_pc' in hosted(first)));
  for (const who of [host, renter]) {
    assert.equal((await sync(who)).rented.find((r) => r.id === mine.rental_id).card_pc, first.rental_id, 'one row on the Rented page');
  }
  await assert.rejects(book(card, { p_stop_with_pc: first.rental_id }), /graphics card right now|free space/, 'one card per PC');
  await end(mine); // (the renter's app was closed for a while, and the host changed the price)
  await db.query("update offers set prices = '{\"gpu_min\": 900000}' where id = $1", [card.id]);
  const again = await book(card, { p_stop_with_pc: first.rental_id, p_expected_prices: { gpu_min: 600_000 } });
  assert.deepEqual([again.card_pc, again.prices], [first.rental_id, { gpu_min: 600_000 }], 'this PC keeps the first price');

  const notice = await db.call(host.uid, 'host_give_notice', { p_rental: first.rental_id, p_minutes: 10 });
  assert.equal(notice.moving, false, 'another PC could not start it without this card');
  assert.equal((await receipt(first)).standby_device, null);
  await db.call(host.uid, 'end_rental', { p_rental: first.rental_id });
  assert.deepEqual([(await receipt(first)).end_reason, (await receipt(again)).end_reason], ['host_left', 'computer_stopped']);
  const penalties = (await db.query('select kind from trust_events where user_id = $1 and delta < 0', [host.uid])).rows;
  assert.ok(penalties.length <= 1, 'leaving counts once, not for the PC and the card');

  await share(host, cap, true, 'minipc');
  const limited = await pc({ p_computer_limit_micro: 5_000_000 });
  await assert.rejects(book(card, { p_stop_with_pc: limited.rental_id }), /running computer/, 'its limit counts for the card too');
  const second = await book(card, { p_budget_pc: limited.rental_id });
  assert.deepEqual([second.card_pc, second.budget_pc, second.prices], [limited.rental_id, limited.rental_id, { gpu_min: 900_000 }]);
  await end(limited);
  assert.deepEqual([(await receipt(second)).state, (await receipt(second)).end_reason], ['ended', 'computer_stopped']);
  assert.deepEqual((await sync(host)).offers.find((o) => o.id === card.id).used, { slots: 0 }, 'the card is free again');
});

test('v17 engine: the PC of someone who is not a friend comes with its card, which I pay for too, or I get nothing and pay nothing', async (t) => {
  const host = await device('engine-card-host');
  const u = await device('engine-card-renter');
  const faster = await device('engine-card-faster');
  await db.call(host.uid, 'device_sync', {
    p_device: host.id, p_address: { tcp: 12345 }, p_info: { ...INFO, ubuntu2604_state: 'ready', ubuntu2604_pct: 99 },
  });
  await share(host, { cores: 4, ram_gb: 16, disk_gb: 60 }, true, 'minipc');
  const card = await share(host, MAIN);
  const e = await renterApp(t, u);
  const find = async () => (await e.call('market.list', { kind: 'minipc' })).find((o) => o.host === `Host #${host.alias}`);
  e.gpuPcRules = { friends: true, everyone: false }; // (what a hotfix can switch back to)
  let offer = await find();
  const rentPc = (more) => e.call('rent.minipc', {
    offerId: offer.offerId, cores: 1, ramGb: 4, diskGb: 10, backup: false, os: 'ubuntu2604', edition: 'desktop',
    agreeRules: legal.load().rulesVersion, expectedPrices: offer.prices, expectedCardHour: 36, graphics: 'hcs-gpu-v1', ...more,
  });
  const receipts = async () => (await db.query('select * from rentals where renter = $1 order by created_at', [u.uid])).rows;
  const cardOf = async (pc) => (await receipts()).find((r) => r.card_pc === pc.rentalId);
  const end = (pc) => e.call('rental.end', pc);

  assert.deepEqual([offer.cardInPc, offer.cardHour, e.state().gpuPc.canAll], [null, null, false]);
  await assert.rejects(rentPc(), /can't give you its graphics card/);
  e.gpuPcRules = { friends: true, everyone: true };
  offer = await find();
  assert.deepEqual([offer.cardInPc, offer.cardHour, e.state().gpuPc.canAll], ['ready', 36, true]);
  await assert.rejects(rentPc({ expectedCardHour: 30 }), /The price changed\. Review the offer again before renting\./);
  assert.deepEqual(await receipts(), []);

  const first = await rentPc();
  const booked = await cardOf(first);
  assert.deepEqual([booked.host_offer, booked.stop_with_pc, booked.budget_pc, booked.prices], [card.id, first.rentalId, null, { gpu_min: 600_000 }]);
  const saved = e.profile.readSecret(`rental-${first.rentalId}`);
  assert.deepEqual([saved.graphics.pc, saved.card], [first.rentalId, { offer: card.id, prices: { gpu_min: 600_000 } }]);
  await e.freshSync();
  const [shown, ...more] = e.state().rentals;
  assert.deepEqual([shown.id, more], [first.rentalId, []], 'the card shows as a part of the PC');
  assert.ok(shown.ratePerHour > 36, 'the PC and its card');
  await end(first);
  assert.equal((await cardOf(first)).state, 'ended', 'the card ends with its PC');

  const limited = await rentPc({ computerLimit: 5 });
  assert.equal((await cardOf(limited)).budget_pc, limited.rentalId, 'the limit of the PC counts for its card too');
  await end(limited);

  const { rpc } = e.hub;
  for (const answers of [true, false]) {
    let taken;
    e.hub.rpc = async (fn, args) => {
      if (args?.p_spec?.in_pc) taken = await rent(faster, card); // (just before I get it)
      if (fn === 'end_rental' && !answers) throw new Error('the hub did not answer in time');
      return rpc(fn, args);
    };
    await assert.rejects(rentPc(), /^Error: This PC's graphics card is in use right now\. Nothing was rented or charged\.$/);
    const last = (await receipts()).at(-1);
    assert.deepEqual([last.kind, last.state, Number(last.charged_micro)], ['minipc', answers ? 'ended' : 'starting', 0]);
    assert.equal(!!e.profile.readSecret(`rental-${last.id}`).card.failed, !answers, 'then its session ends it later');
    await db.call(faster.uid, 'end_rental', { p_rental: taken.rental_id });
  }
});

test('v17: GPU offers ignore preview percentages and stay visible to the previous app', async () => {
  const host = await device('time-host', INFO);
  const renter = await device('time-renter');
  const main = await db.call(host.uid, 'upsert_offer', {
    p_device: host.id, p_kind: 'gpu', p_active: true, p_internet: true, p_agreed_host: '1',
    p_cap: MAIN, p_prices: { gpu_min: 600_000 },
  }, PREVIOUS);
  const extra = await share(host, { ...EXTRA, gpu_time_pct: 50 });
  const own = await db.call(host.uid, 'device_sync', { p_device: host.id }, PREVIOUS);
  assertNoPacing(await db.call(null, 'hub_info'), main, extra, own);
  assert.equal(own.offers.find((o) => o.id === extra.id).gpu_unit, EXTRA.gpu_unit);
  for (const headers of [PREVIOUS, undefined]) {
    const market = await listed(renter, host, headers);
    assertNoPacing(market);
    assert.ok(!JSON.stringify(market).includes(EXTRA.gpu_unit));
    for (const card of [main, extra]) {
      assert.deepEqual(card.cap, MAIN);
      assert.deepEqual(market.find((o) => o.offer_id === card.id).available, MAIN);
    }
  }
  const lease = await rent(renter, extra, {}, PREVIOUS);
  assert.deepEqual(lease.spec, MAIN);
  assert.equal(lease.gpu_name, EXTRA.gpu_name);
  assertNoPacing(lease);
  assert.deepEqual((await listed(renter, host)).map((o) => o.offer_id), [main.id]);
  await db.call(renter.uid, 'end_rental', { p_rental: lease.rental_id }, PREVIOUS);
});

test('v17: checkout still checks the exact card and price, not a stale percentage; only measured jobs are billed', async () => {
  const host = await device('quote-host', INFO);
  const renter = await device('quote-renter');
  const offer = await share(host, { ...EXTRA, gpu_time_pct: 'invalid' });
  const spec = { expected_gpu_name: EXTRA.gpu_name, expected_gpu_time_pct: 73, gpu_time_pct: 50 };
  const checkout = (p_spec, p_expected_prices) => db.call(renter.uid, 'create_rental', {
    p_offer: offer.id, p_renter_device: renter.id, p_spec, p_expected_prices, p_backup: false,
  });
  const before = (await sync(renter)).profile.credits_micro;
  await assert.rejects(checkout({ ...spec, expected_gpu_name: INFO.gpu_name }, offer.prices), /graphics card changed/i);
  await assert.rejects(checkout(spec, { gpu_min: offer.prices.gpu_min - 1 }), /price changed/i);
  const after = await sync(renter);
  assert.deepEqual([after.profile.credits_micro, after.renting], [before, []]);
  assert.deepEqual((await sync(host)).offers[0].used, { slots: 0 });

  const lease = await checkout(spec, offer.prices);
  assert.deepEqual(lease.spec, MAIN);
  const republished = await share(host, { ...EXTRA, gpu_time_pct: 60 });
  assert.deepEqual([republished.id, republished.used], [offer.id, MAIN]);
  const paid = await billJob(host, renter, lease, 48, { gpu_time_pct: 50 });
  const { rows: [report] } = await db.query('select usage, cost_micro from usage_reports where rental_id = $1', [lease.rental_id]);
  const mine = await sync(renter);
  assert.deepEqual([report.usage.gpu_s, Number(report.cost_micro), paid.earned_micro], [48, 480_000, 240_000]);
  assert.deepEqual([mine.renting[0].charged_micro, mine.profile.credits_micro], [480_000, before - 480_000]);
  assertNoPacing(lease, republished, report, mine, await sync(host), await db.call(renter.uid, 'account_overview'));
  await db.call(renter.uid, 'end_rental', { p_rental: lease.rental_id });
  assert.deepEqual((await share(host, EXTRA)).used, { slots: 0 });
});

test('v17: a Bonus-hours request holds the card across a refresh without a pacing setting', async () => {
  const host = await device('time-bonus-host', INFO);
  const renter = await device('time-bonus-renter');
  await db.query('update profiles set cash_hours_milli = 1000 where id = $1', [renter.uid]);
  const publish = (p_cap) => db.call(host.uid, 'upsert_offer', {
    p_device: host.id, p_kind: 'gpu', p_active: true, p_cap,
    p_prices: { gpu_min: 600_000 }, p_accept_cash_hours: true, p_agreed_host: '1',
  });
  const offer = await publish({ ...EXTRA, gpu_time_pct: 80 });
  const request = await db.call(renter.uid, 'create_rental', {
    p_offer: offer.id, p_renter_device: renter.id, p_spec: { expected_gpu_time_pct: null }, p_pay_with: 'cash_hours',
  });
  assert.equal(request.state, 'requested');
  assert.deepEqual((await publish(EXTRA)).used, MAIN);
  assert.deepEqual(await listed(renter, host), []);
  const phone = await db.call(host.uid, 'account_overview', {}, PREVIOUS);
  assert.equal(phone.requests[0].rental_id, request.rental_id);
  await db.call(host.uid, 'answer_rental_request', { p_rental: request.rental_id, p_accept: true }, PREVIOUS);
  const hosted = (await sync(host)).hosting[0];
  assert.deepEqual([hosted.state, hosted.gpu_unit], ['starting', EXTRA.gpu_unit]);
  await billJob(host, renter, request, 12, { run_s: 36 });
  const mine = (await sync(renter)).renting[0];
  assert.deepEqual([mine.hours_used, mine.charged_micro], [0.01, 0]);
  assertNoPacing(request, phone, hosted, mine);
  assert.ok(!JSON.stringify([request, phone, mine]).includes(EXTRA.gpu_unit));
});

test.describe('v17: automatic GPU replacement', () => {
  test.beforeEach(async () => {
    // Each case starts with an empty online market, including previously rented cards.
    await db.query("update devices set last_seen = now() - interval '5 minutes'");
  });

  const connect = (d, address = { tcp: 12345 }) => db.call(d.uid, 'device_sync', { p_device: d.id, p_address: address });
  async function host(name, model, price, info = {}, cap = MAIN) {
    const d = await device(name, { gpu_name: model, ...info });
    await connect(d);
    const publish = (gpu_min) => db.call(d.uid, 'upsert_offer', {
      p_device: d.id, p_kind: 'gpu', p_active: true, p_cap: cap, p_prices: { gpu_min }, p_agreed_host: '1',
    });
    return { ...d, offer: await publish(price), publish };
  }
  const start = (user, h, args = {}) => db.call(user.uid, 'create_rental', {
    p_offer: h.offer.id, p_renter_device: user.id, p_spec: { auto_replace: true }, p_backup: false, ...args,
  });
  const switchCard = (user, r) => db.call(user.uid, 'replace_gpu', { p_device: user.id, p_rental: r.rental_id });
  const end = (d, r) => db.call(d.uid, 'end_rental', { p_rental: r.rental_id });
  const receipt = async (r) => (await db.query('select * from rentals where id = $1', [r.rental_id])).rows[0];
  const mine = async (user, r) => (await sync(user)).renting.find((x) => x.rental_id === r.rental_id);
  const offline = (h) => db.query("update devices set last_seen = now() - interval '91 seconds' where id = $1", [h.id]);

  test('a 5090 gets a temporary 5080, then another 5090 at the original ceiling; the two hosts settle separately', async () => {
    const u = await device('switch-renter');
    await connect(u);
    const a = await host('switch-a', 'NVIDIA GeForce RTX 5090', 600_000);
    const b = await host('switch-b', 'GeForce RTX 5080', 300_000);
    const c = await host('switch-c', 'RTX 5090', 600_001);
    await host('switch-slow', 'RTX 3060', 0);
    await host('switch-mobile', 'NVIDIA GeForce RTX 5090 Laptop GPU', 0);
    await host('switch-amd', 'AMD Radeon RX 7900 XTX', 0);
    assert.equal((await listed(u, a))[0].gpu_replaceable, true);
    const first = await start(u, a);
    assert.equal(first.gpu_root, first.rental_id);
    assert.equal((await switchCard(u, first)).state, 'starting', 'a healthy original is never displaced');
    await assert.rejects(switchCard(b, first), /not your GPU rental/);
    await assert.rejects(switchCard({ ...u, id: b.id }, first), /on this device/);
    const confirm = async (r, seconds) => {
      await db.query("update rentals set last_report = now() - interval '1 minute' where id = $1", [r.rental_id]);
      await db.call(u.uid, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: seconds });
    };
    const bill = (h, r, gpu_s) => db.call(h.uid, 'report_usage', { p_device: h.id, p_rental: r.rental_id, p_usage: { gpu_s } });
    await confirm(first, 12);
    await end(a, first);
    const waiting = await mine(u, first);
    assert.equal(waiting.gpu_waiting, true);
    assert.equal((await sync(u)).inbox.find((i) => i.kind === 'gpu_left').payload.host, a.alias);
    const second = await switchCard(u, first);
    assert.equal(second.state, 'replaced');
    assert.notEqual(second.rental_id, first.rental_id);
    assert.equal((await switchCard(u, first)).state, 'ended', 'a retry cannot acquire a second slot');
    assert.equal((await mine(u, second)).gpu_connecting, true);
    await sync(b);
    const backup = await mine(u, second);
    assert.deepEqual([backup.gpu_root, backup.host.alias, backup.gpu_temporary, backup.gpu_previous.host, backup.prices.gpu_min],
      [first.rental_id, b.alias, true, a.alias, 300_000]);
    assert.equal((await switchCard(u, second)).state, backup.state, 'do not jump back to the host who just left');
    assert.equal((await bill(a, first, 12)).earned_micro, 60_000);
    assert.equal((await bill(a, first, 12)).earned_micro, 0, 'duplicate final report');
    await assert.rejects(bill(a, second, 12), /not the host/);
    await confirm(second, 6);
    await c.publish(600_000);
    const third = await switchCard(u, second);
    await sync(c);
    await sync(c);
    const best = await mine(u, third);
    assert.deepEqual([best.host.alias, best.gpu_temporary, best.gpu_original, best.gpu_previous.upgrade],
      [c.alias, false, 'NVIDIA GeForce RTX 5090', true]);
    assert.equal((await bill(b, second, 6)).earned_micro, 15_000, 'the second host pays the normal fee too');
    assert.equal((await bill(b, second, 6)).earned_micro, 0, 'upgrading does not reopen the old meter');
    const rows = await Promise.all([first, second, third].map(receipt));
    assert.ok(rows[0].ended_at <= rows[1].started_at && rows[1].ended_at <= rows[2].started_at, 'no overlap');
    assert.deepEqual(rows.map((r) => [r.host_device, Number(r.charged_micro), Number(r.gpu_billed_s)]),
      [[a.id, 120_000, 12], [b.id, 30_000, 6], [c.id, 0, 0]]);
    const payments = await db.query('select user_id, delta_micro from ledger where rental_id = $1 order by delta_micro', [second.rental_id]);
    assert.deepEqual(payments.rows.map((p) => [p.user_id, Number(p.delta_micro)]), [[u.uid, -30_000], [b.uid, 15_000]]);
    const events = (await sync(u)).inbox.filter((i) => i.kind === 'gpu_replaced');
    assert.deepEqual(events.map(({ payload: p }) => [p.host, p.name, p.gpu_min, p.temporary, p.upgrade]),
      [[b.alias, 'GeForce RTX 5080', 300_000, true, false], [c.alias, 'RTX 5090', 600_000, false, true]]);
    await end(u, first);
    assert.equal((await receipt(third)).end_reason, 'renter_stopped', 'a Stop racing a handover follows the chain');
    assert.equal((await switchCard(u, third)).state, 'ended');
    assert.equal((await listed(u, c)).length, 1);
  });

  test('only eligible same-vendor cards block another make; return to that vendor when eligible', async () => {
    const u = await device('vendor-renter');
    await connect(u, { relay: 1 });
    const a = await host('vendor-a', 'NVIDIA 5090', 500_000);
    const b = await host('vendor-b', 'RTX 5080', 500_001);
    const amd = await host('vendor-amd', 'Radeon RX 7900 XTX', 100_000);
    await connect(amd, { relay: 1 });
    await connect(b, { relay: 1 });
    const fallback = async (why) => {
      await connect(a, { relay: 1 });
      const first = await start(u, a);
      await offline(a);
      const second = await switchCard(u, first);
      assert.equal((await receipt(first)).end_reason, 'host_lost');
      assert.equal(second.state, 'replaced', why);
      await sync(amd);
      const card = await mine(u, second);
      assert.equal(card.host.alias, amd.alias, why);
      assert.equal(card.gpu_temporary, true);
      return second;
    };
    await end(u, await fallback('over the price ceiling'));
    await b.publish(200_000);
    const other = await device('vendor-other');
    const busy = await rent(other, b.offer);
    await end(u, await fallback('busy'));
    await end(other, busy);
    await connect(b, { p2p: 1 });
    await end(u, await fallback('private renter cannot use direct-only host'));
    await connect(b, { relay: 1 });
    await b.publish(0);
    await db.query('update offers set friend_only = true, friend_id = $1 where id = $2', [other.uid, b.offer.id]);
    await end(u, await fallback('free card reserved for someone else'));
    await db.query('update offers set friend_id = $1 where id = $2', [u.uid, b.offer.id]);
    await offline(b);
    const second = await fallback('offline');
    await connect(b, { relay: 1 });
    await db.query('update profiles set credits_micro = 0, wallet_limit_micro = 1000000, wallet_left_micro = 0 where id = $1', [u.uid]);
    const third = await switchCard(u, second);
    const restored = await receipt(third);
    assert.equal(restored.host_device, b.id, 'restore the original make before the exact model returns');
    assert.equal(restored.friend_only, true);
    const visible = async (viewer) => (await db.call(viewer.uid, 'market_activity', { p_limit: 100 }))
      .renting.some((r) => r.host === b.alias);
    assert.equal(await visible(u), true);
    assert.equal(await visible(other), false, 'a private replacement stays out of the public feed');
    await end(u, third);
  });

  test('a closer band can take over, then the exact model on a second adapter of the same host', async () => {
    const u = await device('bands-renter');
    await connect(u);
    const a = await host('bands-a', 'RTX 4070', 600_000);
    const b = await host('bands-b', 'RTX 5090', 100_000);
    const first = await start(u, a);
    await end(a, first);
    const far = await switchCard(u, first);
    await sync(b);
    const c = await host('bands-c', 'RTX 3090', 300_000, { gpu_units: [EXTRA.gpu_unit] });
    const close = await switchCard(u, far);
    assert.equal((await receipt(close)).host_offer, c.offer.id);
    await sync(c);
    assert.equal((await switchCard(u, close)).state, 'starting', 'no churn back to the cheaper, less similar model');
    const exact = await share(c, { ...EXTRA, gpu_name: 'RTX 4070' });
    const best = await switchCard(u, close);
    assert.equal(best.state, 'replaced');
    assert.equal((await receipt(best)).host_offer, exact.id);
    await end(u, best);
  });

  test('engine: notice, handover between jobs, exact-model upgrade and stale selections', async (t) => {
    const u = await device('engine-renter');
    const a = await host('engine-a', 'NVIDIA RTX 4070', 600_001);
    await host('engine-far', 'RTX 5090', 100_000);
    const b = await host('engine-b', 'RTX 3080', 300_001);
    const c = await host('engine-c', 'RTX 4070', 600_002);
    await host('engine-amd', 'AMD Radeon RX 7800 XT', 100_000);

    const e = await renterApp(t, u);
    const role = e.renterRole;
    role.started = true;
    const toasts = [];
    const jobs = [];
    const FC = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'util.js'), 'utf8'), { window: { FC } });
    e.on('toast', (toast) => toasts.push(toast));
    const job = Promise.withResolvers();
    role.gpuClient = { run: (r) => { jobs.push(r.rental_id); return job.promise; } };
    const live = () => e.state().rentals.filter((r) => r.state !== 'ended');
    const offer = (await e.call('market.list', { kind: 'gpu' })).find((o) => o.offerId === a.offer.id);
    assert.equal(offer.gpuReplaceable, true);
    const { rentalId } = await e.call('rent.gpu', {
      offerId: offer.offerId, expectedGpuName: offer.gpuName, expectedPrices: offer.prices, autoReplace: true,
    });
    e.cart.data().computers.desktop = { rentalIds: ['pc', rentalId] };
    await e.freshSync();
    const original = live()[0].gpuDemo;
    const running = e.call('gpu.runDemo', { demo: 'speedtest', ...original });
    await db.call(a.uid, 'host_give_notice', { p_rental: rentalId, p_minutes: 10 });
    await e.freshSync();
    assert.match(live()[0].notice, /leaving.*Jobs do not move/);
    assert.match(toasts[0].text, /leaving.*replacement/i);
    for (const text of [live()[0].notice, toasts[0].text]) {
      assert.ok(text.includes(`Host #${a.alias}`) && text.includes('NVIDIA RTX 4070'), 'identify the leaving card');
    }
    await db.query("update rentals set quit_at = now() - interval '1 second' where id = $1", [rentalId]);
    await e.freshSync();
    await role.checkFailovers();
    assert.deepEqual(live().map((r) => [r.id, r.state, r.ratePerHour, r.gpuDemo]), [[rentalId, 'searching', null, null]]);
    assert.ok(toasts[1].text.includes(`Host #${a.alias} left (NVIDIA RTX 4070)`));
    job.resolve({ text: 'done', gpuSeconds: 2 });
    await running;
    await role.checkFailovers();
    assert.deepEqual(live().map((r) => [r.state, r.host, r.gpuDemo]), [['starting', `Host #${b.alias}`, null]]);
    assert.equal(toasts.length, 2, 'no success before the replacement host acknowledges');
    await sync(b);
    await e.freshSync();
    const next = live()[0];
    assert.deepEqual([next.computerId, next.gpuName, next.gpuDemo.price], ['desktop', 'RTX 3080', 0.300001]);
    assert.equal(FC.fmt.gpuRate(next), '0.300001 credits per GPU-minute');
    assert.ok(toasts[2].text.includes(`RTX 3080 on Host #${b.alias} · 0.300001 credits per GPU-minute`));
    await assert.rejects(e.call('gpu.runDemo', { demo: 'speedtest', ...original }), /no longer available/);
    await c.publish(600_001);
    await role.checkFailovers();
    await sync(c);
    await e.freshSync();
    await sync(c);
    await e.freshSync();
    assert.deepEqual(live().map((r) => [r.state, r.gpuName, r.host, r.gpuDemo.price]),
      [['active', 'RTX 4070', `Host #${c.alias}`, 0.600001]]);
    assert.equal(FC.fmt.gpuRate(live()[0]), '0.600001 credits per GPU-minute');
    assert.ok(toasts[3].text.includes(`RTX 4070 on Host #${c.alias} · 0.600001 credits per GPU-minute`));
    assert.deepEqual(toasts.map((t) => t.kind), ['warn', 'warn', 'success', 'success']);
    await assert.rejects(e.call('gpu.runDemo', { demo: 'speedtest', ...next.gpuDemo }), /no longer available/);
    assert.deepEqual(jobs, [rentalId], 'no interrupted or stale job ran on the successor');
    await sync(b, { gpu_name: 'RTX 3060' });
    await e.call('rental.end', { rentalId });
    await e.freshSync();
    assert.deepEqual(live(), []);
    assert.equal(e.state().rentals.find((r) => r.id === next.id).gpuName, 'RTX 3080', 'receipts keep the card actually rented');
  });

  test('a free lease stays free, and opt-out, unsupported models and Bonus hours do not start searches', async () => {
    const u = await device('free-gpu-renter');
    await connect(u);
    const a = await host('free-gpu-a', 'Intel Arc A770', 0);
    const b = await host('free-gpu-b', 'Intel Arc A770', 1);
    const original = await start(u, a);
    await end(a, original);
    assert.equal((await switchCard(u, original)).state, 'searching');
    await b.publish(0);
    const free = await switchCard(u, original);
    assert.equal((await receipt(free)).prices.gpu_min, 0);
    await end(u, free);
    const unknown = await host('unknown-gpu', 'Unnamed GPU', 0);
    assert.equal((await start(u, unknown)).gpu_root, undefined);
    for (const spec of [{}, { auto_replace: false }]) {
      const off = await start(u, a, { p_spec: spec });
      assert.equal(off.gpu_root, undefined);
      await end(a, off);
      assert.equal((await switchCard(u, off)).state, 'ended');
    }
    await a.publish(1);
    await db.query('update profiles set cash_hours_milli = 1000 where id = $1', [u.uid]);
    await db.query('update offers set accept_cash_hours = true where id = $1', [a.offer.id]);
    const request = await start(u, a, { p_pay_with: 'cash_hours' });
    assert.equal(request.state, 'requested');
    assert.equal(request.gpu_root, undefined);
    await end(u, request);
  });

  test('search and upgrade preserve the computer limit, timer and original Blender capability', async () => {
    const u = await device('limit-gpu-renter');
    await connect(u);
    const a = await host('limit-gpu-a', 'RTX 5090', 2_000_000, { blender: 'CUDA' });
    const b = await host('limit-gpu-b', 'RTX 5090', 1_500_000);
    const pcOffer = await share(a, { cores: 2, ram_gb: 4, disk_gb: 8 }, true, 'minipc');
    const pc = () => db.call(u.uid, 'create_rental', {
      p_offer: pcOffer.id, p_renter_device: u.id, p_spec: { cores: 1, ram_gb: 2, disk_gb: 4 },
      p_agreed_rules: '1', p_backup: false, p_computer_limit_micro: 1_000_000,
    });
    const firstPc = await pc();
    const one = await start(u, a, { p_budget_pc: firstPc.rental_id });
    await end(a, one);
    assert.equal((await switchCard(u, one)).state, 'searching', 'a non-CUDA offer cannot replace CUDA');
    await db.query("update rentals set stop_at = now() - interval '1 second' where id = $1", [firstPc.rental_id]);
    await sync(b, { gpu_name: 'RTX 5090', blender: 'CUDA' });
    assert.equal((await switchCard(u, one)).state, 'ended');
    assert.equal((await receipt(one)).gpu_match, null, 'a PC timer cancels a search too');
    const nextPc = await pc();
    const first = await start(u, a, { p_budget_pc: nextPc.rental_id });
    await end(a, first);
    const replacement = await switchCard(u, first);
    const next = await receipt(replacement);
    assert.equal(next.budget_pc, nextPc.rental_id);
    assert.equal(next.stop_with_pc, nextPc.rental_id);
    await sync(b);
    await db.query("update rentals set last_report = now() - interval '1 minute' where id = $1", [next.id]);
    await db.call(u.uid, 'report_gpu_use', { p_rental: next.id, p_gpu_s: 60 });
    const bill = await db.call(b.uid, 'report_usage', { p_rental: next.id, p_device: b.id, p_usage: { gpu_s: 60 } });
    assert.equal(bill.earned_micro, 500_000, 'the 1,000,000 that were left, minus the normal fee');
    assert.equal((await receipt(nextPc)).end_reason, 'computer_limit');
    assert.equal((await receipt(replacement)).gpu_match, null);
    assert.equal((await switchCard(u, replacement)).state, 'ended');
  });

  test('after the hub was away, a silent host keeps its rental for 3 minutes', async () => {
    const u = await device('outage-renter');
    await connect(u);
    const a = await host('outage-a', 'RTX 4080', 500_000);
    await host('outage-b', 'RTX 4080', 500_000);
    const first = await start(u, a);
    const up = (minutes) => db.query('update hub_beat set at = now(), up_since = now() - make_interval(mins => $1)', [minutes]);
    const trust = async () => (await db.query('select reason from trust_events where user_id = $1', [a.uid])).rows;
    await up(1);
    await offline(a);
    await switchCard(u, first);
    assert.equal((await receipt(first)).end_reason, null, 'nobody could reach the hub');
    assert.deepEqual(await trust(), []);
    await up(4);
    assert.equal((await switchCard(u, first)).state, 'replaced');
    assert.equal((await receipt(first)).end_reason, 'host_lost');
  });

  test('upgrading the preview preserves active leases and meters; old percentages cannot exclude a replacement', async () => {
    const u = await device('time-switch-renter');
    await connect(u);
    const a = await host('time-switch-a', 'RTX 4070', 600_000, {}, { slots: 2 });
    const b = await host('time-switch-b', 'RTX 4070', 500_000);
    const first = await start(u, a);
    await billJob(a, u, first, 12);

    // Reproduce the preview's separate columns and private helper, not extra capacity or spec keys.
    await db.db.exec(`
      alter table offers add column gpu_time_pct int not null default 100
        check (gpu_time_pct = 100 or (kind = 'gpu' and share_as = 'pc' and gpu_time_pct between 50 and 99));
      alter table rentals add column gpu_time_pct int not null default 100
        check (gpu_time_pct = 100 or (kind = 'gpu' and gpu_time_pct between 50 and 99));
      create function public._gpu_time_json(p_kind text, p_pct int) returns jsonb language sql immutable as $$
        select case when p_kind = 'gpu' then jsonb_build_object('gpu_time_pct', p_pct) else '{}'::jsonb end
      $$;
    `);
    await db.query('update offers set gpu_time_pct = case when id = $1 then 75 else 50 end where id in ($1, $2)',
      [a.offer.id, b.offer.id]);
    await db.query('update rentals set gpu_time_pct = 75 where id = $1', [first.rental_id]);
    const setup = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'setup.sql'), 'utf8');
    await db.db.exec(setup);
    await db.db.exec(setup);
    await db.loadApi();
    await allowPreviousApp();

    const { rows: [old] } = await db.query(`select gpu_time_pct,
      has_function_privilege('authenticated', 'public._gpu_time_json(text,int)', 'execute') as callable
      from offers where id = $1`, [b.offer.id]);
    assert.deepEqual(old, { gpu_time_pct: 50, callable: false });
    const row = await receipt(first);
    assert.deepEqual([row.state, row.gpu_time_pct, Number(row.gpu_billed_s), Number(row.charged_micro)], ['active', 75, 12, 120_000]);
    const own = await db.call(a.uid, 'device_sync', { p_device: a.id }, PREVIOUS);
    const [card] = await listed(u, a, PREVIOUS);
    assert.deepEqual(card.available, MAIN);
    assert.equal((await switchCard(u, first)).state, 'active', 'a healthy card stays put');
    const updated = await a.publish(300_000);
    assert.deepEqual(updated.used, MAIN);
    await billJob(a, u, first, 60);
    const live = await mine(u, first);
    assert.equal(live.gpu_missing, false);
    assert.equal(live.charged_micro, 720_000, 'the meter continues at the original price for all 60 seconds');
    assertNoPacing(own, card, updated, live, await db.call(null, 'hub_info'));

    await end(a, first);
    const next = await switchCard(u, first);
    assert.equal(next.state, 'replaced');
    const hosted = await sync(b);
    const r = await mine(u, next);
    assert.deepEqual([r.host.alias, r.gpu_root, r.charged_micro], [b.alias, first.rental_id, 0]);
    assertNoPacing(hosted, r);
    await end(u, next);
  });
});
