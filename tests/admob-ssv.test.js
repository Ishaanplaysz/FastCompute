'use strict';
// AdMob server-side verification (supabase/functions/admob-ssv): only Google-signed callbacks pay, each one once.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');

const KEY_ID = '3335741209';
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let ssv;
test.before(async () => {
  ssv = await import('../supabase/functions/admob-ssv/ssv.mjs');
});

// A callback like Google sends it: parameters in alphabetical order, then signature and key_id.
function callback({ user = crypto.randomUUID(), tx = crypto.randomBytes(16).toString('hex'), keyId = KEY_ID, key = privateKey, extra = '',
  unit = '8055587869', amount = 50, item = 'credits' } = {}) {
  const query = `ad_network=5450213213286189855&ad_unit=${encodeURIComponent(unit)}&custom_data=hello%20there&reward_amount=${amount}`
    + `&reward_item=${item}&timestamp=1765100000000&transaction_id=${tx}${user ? `&user_id=${user}` : ''}${extra}`;
  const sig = b64url(crypto.sign('sha256', Buffer.from(query), key));
  return { url: `https://hub.example/functions/v1/admob-ssv?${query}&signature=${sig}&key_id=${keyId}`, query, sig, user, tx };
}

function fakeKeys(keys = [{ keyId: Number(KEY_ID), base64: spkiB64 }]) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ keys }) };
  };
  return { fetchFn, calls };
}

function fakeRpc(result = { status: 'allowed' }) {
  const calls = [];
  const rpc = async (fn, args) => {
    calls.push({ fn, args });
    if (result instanceof Error) throw result;
    return result;
  };
  return { rpc, calls };
}

const get = (url) => new Request(url);

test('signed callbacks from the current and previous Android units reach the hub once with the original IDs', async () => {
  const keys = ssv.keyStore(fakeKeys().fetchFn);
  for (const id of ['8055587869', '3943036744']) {
    for (const unit of [id, `ca-app-pub-5413014537901773/${id}`]) {
      const { rpc, calls } = fakeRpc();
      const cb = callback({ unit, item: 'Credits' });
      const res = await ssv.handle(get(cb.url), { keys, rpc });
      assert.equal(res.status, 200, unit);
      assert.deepEqual(await res.json(), { status: 'allowed' });
      assert.deepEqual(calls, [{ fn: 'ssv_ad_reward', args: { p_transaction: cb.tx, p_user: cb.user, p_ad_unit: unit } }]);
    }
  }
});

test("Google-signed callbacks for someone else's ad unit or another reward are refused and pay nothing", async () => {
  const keys = ssv.keyStore(fakeKeys().fetchFn);
  const { rpc, calls } = fakeRpc();
  const status = async (opts) => (await ssv.handle(get(callback(opts).url), { keys, rpc })).status;
  assert.equal(await status({ unit: '1234567890' }), 400, 'another ad unit (anyone can point theirs here)');
  assert.equal(await status({ unit: 'ca-app-pub-1111111111111111/8055587869' }), 400, 'another publisher');
  assert.equal(await status({ unit: 'ca-app-pub-5413014537901773/3943036744x' }), 400);
  assert.equal(await status({ unit: '5224354917' }), 400, 'Google debug unit');
  assert.equal(await status({ unit: '7181132074' }), 400, 'app number, not a rewarded unit');
  assert.equal(await status({ amount: 5000 }), 400, 'another reward amount');
  assert.equal(await status({ item: 'coins' }), 400, 'another reward item');
  assert.equal(calls.length, 0);
});

test('changed, unsigned or wrongly signed callbacks are refused and pay nothing', async () => {
  const { fetchFn } = fakeKeys();
  const keys = ssv.keyStore(fetchFn);
  const { rpc, calls } = fakeRpc();
  const cb = callback();
  const tampered = cb.url.replace('reward_amount=50', 'reward_amount=5000');
  assert.equal((await ssv.handle(get(tampered), { keys, rpc })).status, 400);
  assert.equal((await ssv.handle(get(cb.url.replace(/&signature=[^&]+/, '')), { keys, rpc })).status, 400);
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  assert.equal((await ssv.handle(get(callback({ key: other }).url), { keys, rpc })).status, 400);
  assert.equal((await ssv.handle(get(cb.url.replace(/signature=[^&]+/, 'signature=AAAA')), { keys, rpc })).status, 400);
  assert.equal((await ssv.handle(new Request(cb.url, { method: 'POST' }), { keys, rpc })).status, 405);
  assert.equal(calls.length, 0);
});

test('signatures verify for every DER shape (short and padded r and s)', async () => {
  const spki = new Uint8Array(Buffer.from(spkiB64, 'base64'));
  for (let i = 0; i < 40; i++) {
    const msg = `transaction_id=${i}&user_id=x`;
    const der = crypto.sign('sha256', Buffer.from(msg), privateKey);
    assert.equal(await ssv.verifySignature(msg, b64url(der), spki), true, `signature ${i}`);
    assert.equal(await ssv.verifySignature(`${msg}0`, b64url(der), spki), false);
  }
  assert.throws(() => ssv.derToP1363(new Uint8Array([0x30, 0x03, 0x02, 0x01])), /bad signature/);
});

test("AdMob's console test callback (no FastCompute user) is answered OK but pays nothing", async () => {
  const { fetchFn } = fakeKeys();
  const { rpc, calls } = fakeRpc();
  const keys = ssv.keyStore(fetchFn);
  const noUser = await ssv.handle(get(callback({ user: null, unit: '1234567890', amount: 1, item: 'Reward' }).url), { keys, rpc });
  assert.equal(noUser.status, 200);
  assert.deepEqual(await noUser.json(), { status: 'ignored' });
  assert.equal((await ssv.handle(get(callback({ user: '1234567' }).url), { keys, rpc })).status, 200);
  assert.equal(calls.length, 0);
});

test('keys are cached; an unknown key id loads them again at most once a minute', async () => {
  const { fetchFn, calls } = fakeKeys();
  let t = 0;
  const keys = ssv.keyStore(fetchFn, { now: () => t });
  const { rpc } = fakeRpc();
  await ssv.handle(get(callback().url), { keys, rpc });
  await ssv.handle(get(callback().url), { keys, rpc });
  assert.equal(calls.length, 1, 'cached');
  assert.equal((await ssv.handle(get(callback({ keyId: '42' }).url), { keys, rpc })).status, 400);
  assert.equal(calls.length, 1, 'not again within a minute');
  t = 61_000;
  assert.equal((await ssv.handle(get(callback({ keyId: '42' }).url), { keys, rpc })).status, 400);
  assert.equal(calls.length, 2, 'Google rotated its keys: look again');
  t = 13 * 3600_000;
  await ssv.handle(get(callback().url), { keys, rpc });
  assert.equal(calls.length, 3, 'reloaded after 12 hours');
});

test('when the hub or the key server is down, AdMob is told to try again (HTTP 500)', async () => {
  const { fetchFn } = fakeKeys();
  const down = fakeRpc(new Error('hub: HTTP 503'));
  assert.equal((await ssv.handle(get(callback().url), { keys: ssv.keyStore(fetchFn), rpc: down.rpc })).status, 500);
  const noKeys = ssv.keyStore(async () => ({ ok: false, status: 503 }));
  assert.equal((await ssv.handle(get(callback().url), { keys: noKeys, rpc: fakeRpc().rpc })).status, 500);
});

test('hubRpc sends the service key the way Supabase expects', async () => {
  const sent = [];
  const fetchFn = async (url, opts) => {
    sent.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ status: 'allowed' }) };
  };
  await ssv.hubRpc('https://abc.supabase.co/', 'sb_secret_x', fetchFn)('ssv_ad_reward', { p_transaction: 't' });
  await ssv.hubRpc('https://abc.supabase.co', 'eyJhbGciOi.jwt', fetchFn)('ssv_ad_reward', { p_transaction: 't' });
  assert.equal(sent[0].url, 'https://abc.supabase.co/rest/v1/rpc/ssv_ad_reward');
  assert.deepEqual([sent[0].headers.apikey, sent[0].headers.authorization], ['sb_secret_x', undefined]);
  assert.deepEqual([sent[1].headers.apikey, sent[1].headers.authorization], ['eyJhbGciOi.jwt', 'Bearer eyJhbGciOi.jwt']);
  const failing = ssv.hubRpc('https://abc.supabase.co', 'k', async () => ({ ok: false, status: 401 }));
  await assert.rejects(failing('ssv_ad_reward', {}), /HTTP 401/);
});

test('end to end on the local hub: a verified callback pays 50 credits once, a replay pays nothing', async () => {
  const db = await HubDb.open();
  try {
    const uid = await db.upsertUser({ provider: 'dev', sub: 'ssv-e2e', email: 'ssv-e2e@local.test', meta: { full_name: 'ssv' } });
    await db.call(uid, 'ensure_profile', { p_pc_code: crypto.createHash('sha256').update('ssv-e2e-pc').digest('hex') });
    await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
    // (the phone app asks ad_status before every ad: that says its version and internet address for the callback)
    await db.call(uid, 'ad_status', {}, { 'x-forwarded-for': '203.0.113.9' });
    const rpc = async (fn, args) => (await db.query(`select ${fn}($1, $2::uuid, $3) as j`, [args.p_transaction, args.p_user, args.p_ad_unit])).rows[0].j;
    const keys = ssv.keyStore(fakeKeys().fetchFn);
    const credits = async () => Number((await db.query('select credits_micro from profiles where id = $1', [uid])).rows[0].credits_micro) / 1e6;
    const before = await credits();  // the free 200 depends on the gift rules, not on ads
    const cb = callback({ user: uid });
    assert.deepEqual(await (await ssv.handle(get(cb.url), { keys, rpc })).json(), { status: 'allowed' });
    assert.equal(await credits(), before + 50);
    assert.deepEqual(await (await ssv.handle(get(cb.url), { keys, rpc })).json(), { status: 'duplicate' });
    assert.equal(await credits(), before + 50);
  } finally {
    await db.close();
  }
});
