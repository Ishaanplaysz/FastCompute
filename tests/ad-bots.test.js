'use strict';
// The ad bot finder (hub v9/v14/v15) for apps with the newer ad rules.
// The last 3 tests are what a script could do before hub v15 (abuse review, 15 Dec 2026): random waits, tapping
// "Keep going" before it was asked, and ads all day (setup.sql _ad_steady_run, ad_keep_going, _ad_day_answer).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');

const NEW_ADS_APP = { 'x-fastcompute-version': require('../package.json').version };
let db;

const pcCode = (name) => crypto.createHash('sha256').update(`ad-bots-pc:${name}`).digest('hex');
async function user(name) {
  const uid = await db.upsertUser({ provider: 'dev', sub: `ad-bots-${name}`, email: `${name}@local.test`, meta: { full_name: name } });
  await db.call(uid, 'ensure_profile', { p_pc_code: pcCode(name) }, NEW_ADS_APP);
  await db.query('update profiles set use_days = 7 where id = $1', [uid]);
  await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' }, NEW_ADS_APP);
  return uid;
}
// Earlier paid ads, as seconds ago; the 5-minute wait is reset so the next claim runs.
async function pastAds(uid, secondsAgo) {
  for (const s of secondsAgo) {
    await db.query('insert into ad_claims (user_id, created_at) values ($1, now() - make_interval(secs => $2))', [uid, s]);
  }
  await db.query('update profiles set next_ad_at = null where id = $1', [uid]);
}
const claim = (uid) => db.call(uid, 'claim_ad_reward', {}, { ...NEW_ADS_APP, 'x-forwarded-for': '10.30.0.1' });
// A seeded random number generator, so a "jitter" run is the same every time.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test.before(async () => {
  db = await HubDb.open();
});
test.after(async () => {
  await db.close();
});

test('the bot finder works for today\'s apps too: 12 ads with the same gaps is a strike', async () => {
  const bot = await user('even');
  await pastAds(bot, Array.from({ length: 11 }, (_, i) => 300.4 * (i + 1)));
  assert.equal((await claim(bot)).status, 'banned_6h');
  const person = await user('person');
  await pastAds(person, [313, 640, 951, 1290, 1601, 1934, 2240, 2575, 2890, 3222, 3540]);
  assert.equal((await claim(person)).status, 'allowed');
});

test('a script that waits 5 minutes plus a random 0-40 seconds is found', async () => {
  const r = rng(7);
  const bot = await user('jitter');
  let at = 0;
  await pastAds(bot, Array.from({ length: 30 }, () => (at += 300 + r() * 40)));
  const res = await claim(bot);
  assert.equal(res.status, 'still_here', 'too steady for 25 ads: "Still here?" (never a strike: people can look like this)');
  assert.equal(res.ok, false);
});

test('tapping "Keep going" before "Still here?" was asked does not skip the question', async () => {
  const bot = await user('early-tap');
  await pastAds(bot, Array.from({ length: 34 }, (_, i) => 120 + i * 297 + (i % 4) * 11));
  // 2h45m of ads without a break: the script taps Keep going before the 3 hours, without answering a question.
  await db.call(bot, 'ad_keep_going', {}, NEW_ADS_APP);
  // 20 minutes and 4 ads later (all times moved back 20 minutes): 3 hours without a break.
  await db.query("update ad_claims set created_at = created_at - interval '20 minutes' where user_id = $1", [bot]);
  await db.query(`update profiles set ad_keep_going_at = ad_keep_going_at - interval '20 minutes',
                  ad_still_asked_at = ad_still_asked_at - interval '20 minutes' where id = $1`, [bot]);
  await pastAds(bot, [60, 360, 660, 960]);
  assert.equal((await db.call(bot, 'ad_status', {}, NEW_ADS_APP)).status, 'still_here');
  assert.equal((await db.query('select ad_keep_going_at from profiles where id = $1', [bot])).rows[0].ad_keep_going_at, null,
    'the early tap did not count');
});

test('one account can\'t get paid for ads all day and night', async () => {
  const r = rng(11);
  const bot = await user('all-day');
  let at = 0;
  // 23 hours of ads, 5 minutes apart give or take, with a 25-minute break every 2.5 hours ("Still here?" never comes).
  const times = [];
  for (let i = 0; times.length < 270; i += 1) {
    at += 300 + r() * 25 + (i % 30 === 29 ? 1500 : 0);
    times.push(at);
  }
  await pastAds(bot, times);
  const res = await claim(bot);
  assert.deepEqual([res.status, res.ok, res.day_limit], ['limit_reached', false, 48]);
  assert.match(res.notice, /Come back tomorrow/);
  assert.ok(res.retry_after_seconds > 0 && res.retry_after_seconds <= 24 * 3600);
});

test('the 24-hour limits: 48 paid ads per account, 96 per internet address', async () => {
  const u = await user('day-cap');
  await pastAds(u, Array.from({ length: 47 }, (_, i) => 3000 + i * 1500));  // 47 ads with real breaks
  const last = await claim(u);
  assert.deepEqual([last.status, last.ok, last.ads_today], ['allowed', true, 48]);
  await db.query('update profiles set next_ad_at = null where id = $1', [u]);
  const capped = await claim(u);
  assert.deepEqual([capped.status, capped.ok], ['limit_reached', false]);
  // The oldest of the 48 is 46*1500+3000 seconds old: a new ad fits when it is 24 hours old.
  assert.ok(Math.abs(capped.retry_after_seconds - (24 * 3600 - (3000 + 46 * 1500))) <= 5);
  assert.equal((await db.call(u, 'ad_status', {}, NEW_ADS_APP)).status, 'limit_reached');
  // A farm: 2 accounts filled the address 10.30.0.9 (96 ads), so a 3rd account there is not paid either.
  for (const name of ['farm-a', 'farm-b']) {
    const f = await user(name);
    for (let i = 0; i < 48; i += 1) {
      await db.query("insert into ad_claims (user_id, ip, created_at) values ($1, '10.30.0.9', now() - make_interval(secs => $2))", [f, 60 + i * 1700]);
    }
  }
  const third = await user('farm-c');
  const res = await db.call(third, 'claim_ad_reward', {}, { ...NEW_ADS_APP, 'x-forwarded-for': '10.30.0.9' });
  assert.deepEqual([res.status, res.ok], ['limit_reached', false]);
  assert.match(res.notice, /internet connection/);
  assert.equal((await claim(third)).status, 'allowed', 'another address is fine');
});
