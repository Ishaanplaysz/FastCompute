'use strict';
// Fills a local test hub with hosts, offers and rentals for the Android app, then keeps the test devices
// online (hubs only list devices seen in the last 90 seconds) until you press Ctrl+C.
//
//   node scripts/dev.mjs node scripts/android-seed-hub.js --serve [--port 8799]
//        starts an in-memory local hub on 127.0.0.1 and seeds it (also sets test Trust Scores, times and balances)
//   node scripts/android-seed-hub.js --hub http://127.0.0.1:8799
//        seeds a hub that is already running (node scripts/dev.mjs hub --memory --port 8799 --host 127.0.0.1)
//   options: --user "Alice Test" (the name you type in the app's Test login), --second "Ben Test" (a second
//            account for trying "switch account"), --once (seed and exit)
//
// Hub v4b/v4c: Platform credits plus Bonus hours (the hub calls them cash_hours; no Cash credits). The app user shares
// a laptop that takes Bonus hours, rents from another host (who gives 30 minutes' notice), has a renter on her laptop,
// two Bonus-hours requests to say yes or no to, her own waiting request, one the host said no to, finished rentals
// (one paid with Bonus hours, one where the host left and it moved), a backup bonus and Trust Score changes, so every
// list in the app has something in it. The second account has its own balance, Bonus hours and history. Seeding uses
// the hub's HTTP API (the same one the app uses); --serve mode additionally sets a few numbers directly in the test
// database. Prints no tokens.
const crypto = require('node:crypto');
const path = require('node:path');

const CREDIT = 1_000_000;
const APP_VERSION = require('../package.json').version;

/** The Terms version the apps show: legal/terms.txt, "Version 0.1.0 ..." (the same rule as the phone app). */
let termsVersionCache;
function termsVersion() {
  if (termsVersionCache === undefined) {
    const text = require('node:fs').readFileSync(path.join(__dirname, '..', 'legal', 'terms.txt'), 'utf8');
    termsVersionCache = (/Version\s+([0-9][^\s|]*)/.exec(text) || [])[1] || null;
  }
  return termsVersionCache;
}
class HubError extends Error {
  constructor(status, body) {
    super(`${status} ${body.message || body.error_description || JSON.stringify(body)}`);
    this.status = status;
    this.code = body.code;
  }
}

class HubApi {
  /** agreeToTerms: new test users agree to the bundled Terms right away (hubs from v6), like the apps do. */
  constructor(url, { agreeToTerms = true } = {}) {
    this.url = url.replace(/\/$/, '');
    this.users = new Map(); // name -> { token, uid }
    this.agreeToTerms = agreeToTerms;
  }

  async post(p, body, token) {
    // Like the apps (V0.0.1.4+): every request says which app version it is.
    const headers = { 'content-type': 'application/json', apikey: 'local-test-hub', 'x-fastcompute-version': APP_VERSION };
    if (token) headers.authorization = `Bearer ${token}`;
    let res;
    for (let attempt = 1; ; attempt += 1) {
      try {
        res = await fetch(this.url + p, { method: 'POST', headers, body: JSON.stringify(body || {}) });
        break;
      } catch (e) {
        // A kept-alive connection the hub just closed: the request never reached it, so sending again is safe.
        const code = e.cause?.code || '';
        if (attempt < 3 && /UND_ERR_SOCKET|ECONNRESET|EPIPE/.test(code)) continue;
        throw new Error(`${p}: ${e.message} (${code || e.cause?.message || 'no details'})`);
      }
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) throw new HubError(res.status, json || {});
    return json;
  }

  /**
   * Signs in a test user (creates it with ensure_profile on first use, and agrees to the Terms). Hub v14: each test
   * person is on their own made-up PC (a code), so each gets the free 200 credits.
   */
  async user(name) {
    if (!this.users.has(name)) {
      const s = await this.post('/auth/v1/dev-login', { name });
      this.users.set(name, { token: s.access_token, uid: s.user.id });
      const code = crypto.createHash('sha256').update(`android-seed-pc:${name}`).digest('hex');
      await this.rpcCompat(name, 'ensure_profile', {}, { p_pc_code: code });
      if (this.agreeToTerms) await this.acceptTerms(name);
    }
    return this.users.get(name);
  }

  /** accept_terms with the version of legal/terms.txt (skipped on hubs from before the Terms). */
  async acceptTerms(name, ageGroup = 'adult') {
    try {
      return await this.rpc(name, 'accept_terms', { p_version: termsVersion(), p_age_group: ageGroup, p_client: 'phone' });
    } catch (e) {
      if (e.code === 'PGRST202') return null;
      throw e;
    }
  }

  async rpc(name, fn, body = {}) {
    const { token } = await this.user(name);
    return this.post(`/rest/v1/rpc/${fn}`, body, token);
  }

  // Hubs grow over time: retry without the newer arguments when an older hub does not know them (PGRST202).
  async rpcCompat(name, fn, body, newer) {
    try {
      return await this.rpc(name, fn, { ...body, ...newer });
    } catch (e) {
      if (e.code !== 'PGRST202' || !Object.keys(newer).length) throw e;
      return this.rpc(name, fn, body);
    }
  }
}

/**
 * Seeds the hub. `db` (optional, in-process HubDb) allows test-only tweaks: Trust Scores, times and balances.
 * Returns { api, devices, ids, appUid, secondUid, heartbeat() }.
 */
async function seed({ hubUrl, db = null, appUser = 'Alice Test', secondUser = 'Ben Test', log = console.log }) {
  const api = new HubApi(hubUrl);
  const devices = []; // { owner, id, alias, name }
  const ids = {};

  const device = async (owner, name, info) => {
    const pubkey = crypto.randomBytes(32).toString('base64');
    const d = await api.rpc(owner, 'register_device', { p_pubkey: pubkey, p_name: name, p_info: info });
    await api.rpc(owner, 'device_sync', { p_device: d.id, p_address: null, p_info: null, p_inbox_after: null });
    devices.push({ owner, id: d.id, alias: d.alias, name });
    return d.id;
  };
  // v4b: Platform credits, plus Cash hours (the host says yes first). Never send Cash-credit arguments:
  // hubs reject arguments they do not know.
  const share = (owner, dev, kind, cap, prices, { internet = true, shareAs = null, cashHours = false } = {}) => {
    const body = { p_device: dev, p_kind: kind, p_active: true, p_cap: cap, p_prices: prices, p_internet: internet };
    const newer = {};
    if (shareAs) newer.p_share_as = shareAs;
    if (cashHours) newer.p_accept_cash_hours = true;
    // Hubs from v7: turning sharing on needs a yes to the host rules (legal/host.txt), like the PC app sends.
    newer.p_agreed_host = '1';
    return api.rpcCompat(owner, 'upsert_offer', body, newer);
  };
  const rent = (renter, renterDevice, offer, spec, payWith = null) => {
    const body = { p_offer: offer.id, p_renter_device: renterDevice, p_spec: spec, p_backup: false };
    if (payWith) body.p_pay_with = payWith;
    // Hubs from v6: renting a mini-PC or storage needs a yes to the FastCompute rules.
    return api.rpcCompat(renter, 'create_rental', body, offer.kind === 'gpu' ? {} : { p_agreed_rules: '1' });
  };
  const tryStep = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      log(`skipped: ${label} (${e.message})`);
      return null;
    }
  };
  const sql = async (label, text, params) => {
    if (!db) return null;
    return tryStep(label, () => db.query(text, params));
  };
  const ended = []; // [rental id, minutes it ran, minutes ago it ended]
  const stop = async (who, r, minutes, agoMinutes, label) => {
    if (!r) return;
    const done = await tryStep(label, () => api.rpc(who, 'end_rental', { p_rental: r.rental_id }));
    if (done) ended.push([r.rental_id, minutes, agoMinutes]);
  };

  // Hosts
  const bob = await device('Bob Host', "Bob's gaming PC", {
    cpu: 'AMD Ryzen 9 7950X 16-Core Processor', cores: 32, ram_gb: 64, gpu_name: 'NVIDIA GeForce RTX 4090', accel: 'whpx',
  });
  const bobPc = await share('Bob Host', bob, 'minipc', { cores: 16, ram_gb: 32, disk_gb: 500 },
    { cpu_core_h: 1 * CREDIT, ram_gb_h: CREDIT / 2, disk_gb_day: CREDIT / 5, net_gb: CREDIT / 2 });
  const bobGpu = await share('Bob Host', bob, 'gpu', { slots: 2 }, { gpu_min: CREDIT / 10 }, { cashHours: true });
  await share('Bob Host', bob, 'storage', { gb: 1000 }, { gb_day: CREDIT / 5 });

  const carol = await device('Carol Host', "Carol's mini PC", { cpu: 'Intel Core i5-12400', cores: 12, ram_gb: 32, accel: 'tcg' });
  const carolPc = await share('Carol Host', carol, 'minipc', { cores: 8, ram_gb: 16, disk_gb: 200 },
    { cpu_core_h: 0.8 * CREDIT, ram_gb_h: 0.4 * CREDIT, disk_gb_day: 0.1 * CREDIT, net_gb: 0.5 * CREDIT }, { internet: false, cashHours: true });
  const carolStore = await share('Carol Host', carol, 'storage', { gb: 250 }, { gb_day: 0.15 * CREDIT });

  const erin = await device('Erin Host', "Erin's workstation", {
    cpu: 'Intel Core i7-13700K', gpu_name: 'NVIDIA GeForce RTX 3060', accel: 'whpx',
  });
  const erinGpu = await share('Erin Host', erin, 'gpu', { slots: 1 }, { gpu_min: 0.08 * CREDIT });

  // The app user shares her laptop.
  const appUid = (await api.user(appUser)).uid;
  const first = appUser.split(' ')[0];
  const alice = await device(appUser, `${first}'s laptop`, { cpu: 'Intel Core i7-1255U', cores: 12, ram_gb: 16, accel: 'whpx' });
  const aliceOffer = await share(appUser, alice, 'minipc', { cores: 4, ram_gb: 8, disk_gb: 100 },
    { cpu_core_h: 0.9 * CREDIT, ram_gb_h: 0.4 * CREDIT, disk_gb_day: 0.1 * CREDIT, net_gb: 0.5 * CREDIT }, { cashHours: true });

  // Old "Share a part" offers (PC apps before V0.0.1.7 made them): the phone must not list them on the Market.
  const bobRam = await tryStep('Bob shares a RAM part', () => share('Bob Host', bob, 'minipc', { cores: 2, ram_gb: 16, disk_gb: 4 },
    { cpu_core_h: 0, ram_gb_h: 0.4 * CREDIT, disk_gb_day: 0, net_gb: 0 }, { shareAs: 'ram', cashHours: true }));
  const carolCpu = await tryStep('Carol shares a CPU part', () => share('Carol Host', carol, 'minipc', { cores: 4, ram_gb: 4, disk_gb: 4 },
    { cpu_core_h: 0.7 * CREDIT, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 }, { shareAs: 'cpu' }));
  const erinPart = await tryStep('Erin shares a GPU part', () => share('Erin Host', erin, 'gpu', { slots: 1 }, { gpu_min: 0.06 * CREDIT }, { shareAs: 'gpu' }));
  await tryStep('Carol shares a storage part', () => share('Carol Host', carol, 'storage', { gb: 100 }, { gb_day: 0.1 * CREDIT }, { shareAs: 'storage' }));

  // Test-only Trust Scores (in-process hub only).
  const bobUid = (await api.user('Bob Host')).uid;
  const carolUid = (await api.user('Carol Host')).uid;
  const erinUid = (await api.user('Erin Host')).uid;
  const daveUid = (await api.user('Dave Renter')).uid;
  const frankUid = (await api.user('Frank Renter')).uid;
  const ginaUid = (await api.user('Gina Renter')).uid;
  const secondUid = secondUser ? (await api.user(secondUser)).uid : null;
  await sql('trust scores', `
    update profiles p set trust_minipc = v.m, trust_gpu = v.g, trust_storage = v.s, trust_renter = v.r
    from (values ($1::uuid, 12, 4, 6, 2), ($2::uuid, 3, 0, 9, 1), ($3::uuid, 0, 7, 0, 0), ($4::uuid, 5, 0, 0, 3),
                 ($5::uuid, 0, 0, 0, 4), ($6::uuid, 0, 0, 0, 2), ($7::uuid, 0, 0, 0, 1)) as v(id, m, g, s, r)
    where p.id = v.id`, [bobUid, carolUid, erinUid, appUid, frankUid, daveUid, ginaUid]);
  // Hub v14: these people used FastCompute on 7 days already, so what they earn counts at once (not held 24 hours).
  await sql('used on 7 days', 'update profiles set use_days = 7 where id = any($1::uuid[])',
    [[bobUid, carolUid, erinUid, appUid, daveUid, frankUid, ginaUid, secondUid].filter(Boolean)]);
  // Test-only Cash hours (earned by sharing: 1 per 500 credits) and progress toward the next one.
  await sql('cash hours', `
    update profiles p set cash_hours_milli = v.h, cash_progress_micro = v.pr
    from (values ($1::uuid, 2500, 120000000::bigint), ($2::uuid, 3500, 0::bigint), ($3::uuid, 1500, 0::bigint),
                 ($4::uuid, 750, 40000000::bigint)) as v(id, h, pr)
    where p.id = v.id`, [appUid, frankUid, ginaUid, secondUid]);

  // Renters' own computers.
  const dave = await device('Dave Renter', "Dave's laptop", { cpu: 'Apple M2 (VM)', accel: 'tcg' });
  const frank = await device('Frank Renter', "Frank's PC", { cpu: 'AMD Ryzen 5 5600', accel: 'whpx' });

  // Running now: the app user rents from Bob, Dave rents the app user's laptop, Frank rents Erin's GPU.
  ids.aliceRental = await tryStep('Alice rents from Bob', () => rent(appUser, alice, bobPc, { cores: 2, ram_gb: 4, disk_gb: 20 }));
  ids.daveRental = await tryStep('Dave rents from the app user', () => rent('Dave Renter', dave, aliceOffer, { cores: 1, ram_gb: 2, disk_gb: 10 }));
  ids.frankGpu = await tryStep('Frank rents Erin\'s GPU', () => rent('Frank Renter', frank, erinGpu, { slots: 1 }));

  // Finished in the last 7 days (History): as renter, as host, and other people's.
  if (bobRam) await stop('Dave Renter', await tryStep('Dave rents Bob\'s RAM part', () => rent('Dave Renter', dave, bobRam, { cores: 1, ram_gb: 8, disk_gb: 1 })), 130, 20, 'Dave stops it');
  if (carolCpu) await stop('Carol Host', await tryStep('Frank rents Carol\'s CPU part', () => rent('Frank Renter', frank, carolCpu, { cores: 2, ram_gb: 1, disk_gb: 1 })), 45, 90, 'Carol stops sharing it');
  await stop(appUser, await tryStep('Alice rents Carol\'s storage', () => rent(appUser, alice, carolStore, { gb: 20 })), 15, 60 * 26, 'Alice stops it');
  await stop('Frank Renter', await tryStep('Frank rents the app user\'s laptop', () => rent('Frank Renter', frank, aliceOffer, { cores: 1, ram_gb: 1, disk_gb: 5 })), 40, 180, 'Frank stops it');
  const outOfCredit = await tryStep('Dave rents Carol\'s storage', () => rent('Dave Renter', dave, carolStore, { gb: 50 }));
  await stop('Dave Renter', outOfCredit, 300, 60 * 50, 'Dave\'s storage rental ends');
  if (outOfCredit) {
    await sql('out of credit', `update rentals set state = 'out_of_credit', end_reason = 'out_of_credit' where id = $1`, [outOfCredit.rental_id]);
  }

  // Cash hours (hubs from v4b): two people ask to use the app user's laptop (she says yes or no in the app),
  // she waits for Bob's yes, Carol said no to her, and one of her rentals paid with Cash hours already finished.
  const gina = await device('Gina Renter', "Gina's laptop", { cpu: 'Intel Core i3-1115G4', accel: 'tcg' });
  ids.frankRequest = await tryStep('Frank asks for the app user\'s laptop with Cash hours',
    () => rent('Frank Renter', frank, aliceOffer, { cores: 1, ram_gb: 1, disk_gb: 5 }, 'cash_hours'));
  ids.ginaRequest = await tryStep('Gina asks too', () => rent('Gina Renter', gina, aliceOffer, { cores: 1, ram_gb: 1, disk_gb: 5 }, 'cash_hours'));
  const askedCarol = await tryStep('Alice asks Carol with Cash hours', () => rent(appUser, alice, carolPc, { cores: 2, ram_gb: 2, disk_gb: 10 }, 'cash_hours'));
  if (askedCarol && await tryStep('Carol says no', () => api.rpc('Carol Host', 'answer_rental_request', { p_rental: askedCarol.rental_id, p_accept: false }))) {
    ids.aliceDenied = askedCarol;
    await sql('denied times', `update rentals set created_at = now() - interval '52 minutes', ended_at = now() - interval '50 minutes' where id = $1`,
      [askedCarol.rental_id]);
  }
  // (Finished before she asks Bob for his GPU: a host gets only one waiting request per renter.)
  if (bobRam) {
    const r = await tryStep('Alice asks for Bob\'s RAM part with Cash hours', () => rent(appUser, alice, bobRam, { cores: 1, ram_gb: 8, disk_gb: 1 }, 'cash_hours'));
    if (r && await tryStep('Bob says yes', () => api.rpc('Bob Host', 'answer_rental_request', { p_rental: r.rental_id, p_accept: true }))) {
      // 25 minutes of use: 1 Cash hour pays for 1 hour, so about 0.42 Cash hours. (Hub v15: only use after "ready" counts.)
      if (db) {
        await sql('cash-hours use', `update rentals set started_at = now() - interval '25 minutes', ready_at = now() - interval '25 minutes',
          last_report = now() - interval '25 minutes' where id = $1`, [r.rental_id]);
        await tryStep('Bob reports the use', () => api.rpc('Bob Host', 'report_usage',
          { p_rental: r.rental_id, p_device: bob, p_usage: { cpu_core_s: 1500, ram_gb_s: 8 * 1500, disk_gb_s: 1500, net_gb: 0 } }));
      }
      await stop(appUser, r, 25, 45, 'Alice stops it');
      ids.aliceCashHours = r;
    }
  }
  ids.aliceWaiting = await tryStep('Alice asks Bob with Cash hours', () => rent(appUser, alice, bobGpu, { slots: 1 }, 'cash_hours'));
  if (ids.aliceWaiting) {
    // Test-only: her own request keeps waiting for the whole test run (hosts normally have 10 minutes).
    await sql('waiting longer', `update rentals set request_expires_at = now() + interval '45 minutes' where id = $1`, [ids.aliceWaiting.rental_id]);
  }

  // The second app account: its own balance and one finished rental.
  if (secondUser) {
    const second = await device(secondUser, `${secondUser.split(' ')[0]}'s tablet`, { cpu: 'Snapdragon 8 Gen 2 (VM)', accel: 'tcg' });
    if (erinPart) await stop(secondUser, await tryStep('the second account rents Erin\'s GPU part', () => rent(secondUser, second, erinPart, { slots: 1 })), 10, 35, 'it stops');
    await sql('second balance', `update profiles set credits_micro = $2, trust_renter = 1 where id = $1`, [secondUid, 1_234_500_000]);
  }

  // Hub v10: Carol chose to show a username instead of her ID (older hubs: skipped, everyone shows IDs).
  if (await tryStep('Carol shows a username', () => api.rpc('Carol Host', 'set_public_name', { p_name: 'CarolCloud' }))) ids.carolName = 'CarolCloud';

  // Test-only times so the lists show real-looking durations (in-process hub only).
  for (const [id, minutes, ago] of ended) {
    await sql('history times', `update rentals set created_at = now() - make_interval(mins => $2::int + $3::int),
      started_at = now() - make_interval(mins => $2::int + $3::int), ended_at = now() - make_interval(mins => $3::int),
      last_report = now() - make_interval(mins => $3::int) where id = $1`, [id, minutes, ago]);
  }
  for (const r of [ids.aliceRental, ids.daveRental, ids.frankGpu]) {
    if (r) {
      await sql('running times', `update rentals set created_at = now() - interval '25 minutes', started_at = now() - interval '25 minutes',
        ready_at = now() - interval '25 minutes', last_report = now() - interval '25 minutes' where id = $1`, [r.rental_id]);
    }
  }
  // Host notice (hubs from v4c): Bob will stop sharing the PC the app user rents in an hour (longer than a full test
  // run, so it does not leave halfway through); it then moves by itself, or ends.
  if (ids.aliceRental) {
    ids.bobNotice = await tryStep('Bob gives 60 minutes notice', () => api.rpc('Bob Host', 'host_give_notice', { p_rental: ids.aliceRental.rental_id, p_minutes: 60 }));
  }
  // Test-only history (in-process hub only): a backup bonus for the app user (+0.25 Bonus hour), why her Trust Score
  // changed, and a rental that ended because its host left after giving notice (no other host to move to).
  if (db) {
    await sql('backup bonus', `insert into ledger (user_id, delta_micro, reason, currency, created_at)
      values ($1, 250, 'backup_bonus', 'cash_hours', now() - interval '3 hours')`, [appUid]);
    await sql('backup bonus balance', 'update profiles set cash_hours_milli = cash_hours_milli + 250 where id = $1', [appUid]);
    await sql('trust events', `insert into trust_events (user_id, kind, delta, reason, created_at) values
      ($1, 'minipc', 1, 'stayed_online', now() - interval '3 days'),
      ($1, 'minipc', -2, 'left_with_short_notice', now() - interval '2 days'),
      ($1, 'minipc', -5, 'quit_without_notice', now() - interval '1 day')`, [appUid]);
    if (bobRam) {
      await sql('host left', `update rentals set end_reason = 'host_left'
        where host_offer = $1 and renter <> $2 and state = 'ended'`, [bobRam.id, appUid]);
    }
  }
  // The hosts report 25 minutes of use: renters pay, hosts earn (the app's Credits history shows both).
  const usage = (spec) => ({ cpu_core_s: (spec.cores || 0) * 1500, ram_gb_s: (spec.ram_gb || 0) * 1500, disk_gb_s: (spec.disk_gb || 0) * 1500, net_gb: 0, gpu_s: spec.slots ? 1500 : 0 });
  if (db) {
    if (ids.aliceRental) await tryStep('Bob reports use', () => api.rpc('Bob Host', 'report_usage', { p_rental: ids.aliceRental.rental_id, p_device: bob, p_usage: usage(ids.aliceRental.spec || { cores: 2, ram_gb: 4, disk_gb: 20 }) }));
    if (ids.daveRental) await tryStep('the app user reports use', () => api.rpc(appUser, 'report_usage', { p_rental: ids.daveRental.rental_id, p_device: alice, p_usage: usage(ids.daveRental.spec || { cores: 1, ram_gb: 2, disk_gb: 10 }) }));
    if (ids.frankGpu) await tryStep('Erin reports use', () => api.rpc('Erin Host', 'report_usage', { p_rental: ids.frankGpu.rental_id, p_device: erin, p_usage: usage({ slots: 1 }) }));
  }

  const heartbeat = async () => {
    for (const d of devices) {
      try {
        await api.rpc(d.owner, 'device_sync', { p_device: d.id, p_address: null, p_info: null, p_inbox_after: null });
      } catch (e) {
        log(`heartbeat ${d.name}: ${e.message}`);
      }
    }
  };

  log(`seeded ${api.url}: ${devices.map((d) => `${d.name} = Host #${d.alias}`).join(', ')}`);
  const activity = await tryStep('market_activity', () => api.rpc(appUser, 'market_activity', { p_limit: 30 }));
  if (activity) log(`market_activity: renting=${activity.renting.length} history=${activity.history.length}`);
  return { api, devices, ids, appUid, secondUid, heartbeat };
}

module.exports = { seed, HubApi, CREDIT, termsVersion };

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
  };
  (async () => {
    let hubUrl = opt('--hub', 'http://127.0.0.1:8799');
    let db = null;
    if (args.includes('--serve')) {
      if (process.env.NODE_PATH) require('node:module').Module._initPaths();
      const { startHub } = require(path.join(__dirname, '..', 'hub-local', 'server.js'));
      const port = Number(opt('--port', 8799));
      const hub = await startHub({ port, host: '127.0.0.1', dataDir: null });
      hubUrl = `http://127.0.0.1:${hub.port}`;
      db = hub.db;
      console.log(`local test hub (in memory) on ${hubUrl}`);
    }
    const seeded = await seed({ hubUrl, db, appUser: opt('--user', 'Alice Test'), secondUser: opt('--second', 'Ben Test') });
    if (args.includes('--once') && !args.includes('--serve')) return;
    setInterval(seeded.heartbeat, 30_000);
    if (process.send && db) {
      // Started by scripts/android-e2e.js: answer its test-only SQL over IPC and stop with it.
      process.on('message', async (msg) => {
        if (!msg || msg.type !== 'query') return;
        try {
          const r = await db.query(msg.sql, msg.params || []);
          // Like PostgREST's "reload schema": the hub then sees functions that were added, renamed or removed.
          if (msg.reloadApi && typeof db.loadApi === 'function') await db.loadApi();
          process.send({ id: msg.id, rows: r.rows });
        } catch (e) {
          process.send({ id: msg.id, error: e.message });
        }
      });
      process.on('disconnect', () => process.exit(0));
      process.send({ type: 'ready', hubUrl, appUid: seeded.appUid, secondUid: seeded.secondUid, ids: seeded.ids });
    } else {
      console.log('keeping the test devices online (every 30 s); press Ctrl+C to stop');
    }
  })().catch((e) => {
    console.error(`seeding failed: ${e.stack || e}`);
    process.exit(1);
  });
}
