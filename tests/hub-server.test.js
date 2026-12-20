'use strict';
// The local test hub (hub-local/server.js) over real HTTP and WebSocket: the Supabase-shaped HTTP facade (used by the
// phone app), the WebSocket protocol (used by the PC app), PostgREST-style error answers, the app-version header that
// makes old apps "out of support", and which internet address the hub sees (x-forwarded-for).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const WebSocket = require('ws');
const { startHub } = require('../hub-local/server');
const { hubError } = require('../engine/hub/errors');
const { compareVersions } = require('../engine/version');

const SUPPORT = 'Support.FastCompute@gmail.com';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP_VERSION = require('../package.json').version;
let hub;
let base;

test.before(async () => {
  hub = await startHub({ port: 0, dataDir: null });
  base = `http://127.0.0.1:${hub.port}`;
});

test.after(async () => {
  await hub.close();
});

// Like the apps (V0.0.1.4+), requests say this app version unless a test sets x-fastcompute-version (null = not at all).
function appHeaders(headers) {
  const all = { 'x-fastcompute-version': APP_VERSION, ...headers };
  for (const k of Object.keys(all)) if (all[k] === null || all[k] === undefined) delete all[k];
  return all;
}

async function post(path, body = {}, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...appHeaders(headers) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers };
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

async function devLogin(name) {
  const r = await post('/auth/v1/dev-login', { name });
  assert.equal(r.status, 200, r.text);
  return r.json;
}

// Changes the hub's served versions for one test (the database is this file's own, in memory).
async function withVersions({ min, latest }, fn) {
  const { rows: [old] } = await hub.db.query('select min_app, latest_app from hub_meta where id = 1');
  await hub.db.query('update hub_meta set min_app = $1, latest_app = $2 where id = 1', [min, latest]);
  try {
    return await fn();
  } finally {
    await hub.db.query('update hub_meta set min_app = $1, latest_app = $2 where id = 1', [old.min_app, old.latest_app]);
  }
}

// A WebSocket client speaking the hub protocol: send({ op, ... }) resolves with the hub's answer.
function connect(headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(hub.url, { headers: appHeaders(headers) });
    const waiting = new Map();
    const notes = [];
    let next = 1;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.op === 'notify') notes.push(msg);
      else waiting.get(msg.id)?.(msg);
    });
    ws.once('error', reject);
    ws.once('open', () => resolve({
      ws,
      notes,
      send: (msg) => new Promise((done) => {
        const id = next++;
        waiting.set(id, done);
        ws.send(JSON.stringify({ ...msg, id }));
      }),
      close: () => ws.terminate(),
    }));
  });
}

const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

// hub v15: the free 200 credits come once the Terms are agreed.
async function agreeTerms(token) {
  const r = await post('/rest/v1/rpc/accept_terms', { p_version: '0.1.4', p_age_group: 'adult' }, bearer(token));
  assert.equal(r.status, 200, r.text);
}

test('dev sign-in over HTTP gives a Supabase-style session for 30 days; the same name is the same person', async () => {
  const before = Math.floor(Date.now() / 1000);
  const s = await devLogin('Hana');
  assert.deepEqual(Object.keys(s).sort(), ['access_token', 'expires_at', 'expires_in', 'refresh_token', 'token_type', 'user']);
  assert.equal(s.refresh_token, s.access_token);
  assert.equal(s.token_type, 'bearer');
  assert.equal(s.expires_in, 30 * 24 * 3600);
  assert.ok(s.expires_at >= before + s.expires_in && s.expires_at <= before + s.expires_in + 60);
  assert.match(s.user.id, UUID_RE);

  const again = await devLogin('  hana ');
  assert.equal(again.user.id, s.user.id);
  assert.notEqual(again.access_token, s.access_token, 'every sign-in is its own session');
  // hub v14: the free 200 credits come with the PC's scrambled code (once per PC); v15: once the Terms are agreed
  const pc = { p_pc_code: crypto.createHash('sha256').update('hub-server-test-pc:hana').digest('hex') };
  assert.equal((await post('/rest/v1/rpc/ensure_profile', pc, bearer(s.access_token))).status, 200);
  await agreeTerms(s.access_token);
  for (const token of [s.access_token, again.access_token]) {
    const p = await post('/rest/v1/rpc/ensure_profile', pc, bearer(token));
    assert.equal(p.status, 200, p.text);
    assert.equal(p.json.id, s.user.id);
    assert.equal(p.json.credits_micro, 200_000_000);
  }
});

test('dev sign-in refuses names that are not simple, and different names are different people', async () => {
  for (const name of ['', '   ', '<script>', "O'Neil", 'a@b.c', '\u{1F642}', null, undefined]) {
    const r = await post('/auth/v1/dev-login', { name });
    assert.equal(r.status, 400, String(name));
    assert.deepEqual(r.json, {
      error: 'invalid_grant', error_description: 'pick a simple name (letters and numbers)', message: 'pick a simple name (letters and numbers)',
    });
  }
  for (const body of ['[1,2]', '"text"']) {
    const r = await post('/auth/v1/dev-login', body);
    assert.equal(r.status, 400, body);
    assert.equal(r.json.error, 'invalid_grant');
  }
  const broken = await post('/auth/v1/dev-login', '{"name":');
  assert.equal(broken.status, 400);
  assert.equal(broken.json.code, 'PGRST102');

  // Letters from any language are allowed, so they must not all end up as one test account.
  const ids = [];
  for (const name of ['Zo\u00eb', 'Zo\u00e9', '\u674e', '\u738b', 'Zoe']) ids.push((await devLogin(name)).user.id);
  assert.equal(new Set(ids).size, ids.length, `names shared an account: ${ids.join(' ')}`);
});

test('refresh: a live session is handed back, an ended one is refused', async () => {
  const s = await devLogin('Rafa');
  const ok = await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: s.refresh_token });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.access_token, s.access_token);
  assert.equal(ok.json.user.id, s.user.id);

  for (const body of [{ refresh_token: 'x'.repeat(43) }, { refresh_token: 'short' }, {}, { refresh_token: 42 }]) {
    const r = await post('/auth/v1/token?grant_type=refresh_token', body);
    assert.equal(r.status, 401, JSON.stringify(body));
    assert.equal(r.json.error, 'invalid_grant');
    assert.match(r.json.message, /session expired/);
  }
  await hub.db.deleteSession(s.access_token); // signed out somewhere else
  assert.equal((await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: s.refresh_token })).status, 401);
  assert.equal((await post('/rest/v1/rpc/ensure_profile', {}, bearer(s.access_token))).status, 401);

  const other = await post('/auth/v1/token?grant_type=password', { email: 'a@b.c', password: 'x' });
  assert.equal(other.status, 400);
  assert.equal(other.json.message, 'unsupported grant_type');
});

test('Google sign-in checks the provider and the nonce before anything is sent to Google', async (t) => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, ...rest) => {
    if (/googleapis\.com/.test(String(url))) {
      asked.push(String(url));
      return Promise.reject(new Error('no internet in tests'));
    }
    return realFetch(url, ...rest);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = (claims) => `${b64({ alg: 'RS256' })}.${b64(claims)}.c2ln`;
  const hashed = crypto.createHash('sha256').update('the-raw-nonce').digest('hex');
  const grant = (body) => post('/auth/v1/token?grant_type=id_token', body);

  const cases = [
    [{ provider: 'apple', id_token: jwt({ nonce: hashed }), nonce: 'the-raw-nonce' }, 'only Google sign-in is supported'],
    [{ provider: 'google', id_token: jwt({ nonce: hashed }), nonce: 'another-nonce' }, 'Nonces mismatch'],
    [{ provider: 'google', id_token: jwt({ nonce: hashed }) }, 'Passed nonce and nonce in id_token should either both exist or not.'],
    [{ provider: 'google', id_token: jwt({}), nonce: 'the-raw-nonce' }, 'Passed nonce and nonce in id_token should either both exist or not.'],
  ];
  for (const [body, message] of cases) {
    const r = await grant(body);
    assert.equal(r.status, 400, message);
    assert.equal(r.json.error, 'invalid_grant');
    assert.equal(r.json.message, message);
  }
  assert.deepEqual(asked, [], 'nothing went to Google');
});

test('hub_info works signed out and tells apps which versions the hub serves', async () => {
  const { rows: [meta] } = await hub.db.query('select * from hub_meta where id = 1');
  const r = await post('/rest/v1/rpc/hub_info');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^application\/json/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.json.hub, meta.hub_version);
  assert.equal(r.json.latest, meta.latest_app);
  assert.equal(r.json.min, meta.min_app);
  assert.equal(r.json.download, meta.download_url);
  assert.equal(r.json.support, SUPPORT);
  assert.ok(compareVersions(r.json.min, r.json.latest) <= 0, 'the oldest served version is not newer than the newest');

  const get = await fetch(`${base}/rest/v1/rpc/hub_info`);
  assert.equal(get.status, 405);
  assert.deepEqual(await get.json(), { message: 'use POST' });
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.equal(await home.text(), 'FastCompute local hub\n');
});

test('signed-in functions need a live session, and a wrong token is never treated as signed out', async () => {
  const unauthorized = { code: 'PGRST301', message: 'not signed in or the session expired' };
  const none = await post('/rest/v1/rpc/ensure_profile');
  assert.equal(none.status, 401);
  assert.deepEqual(none.json, unauthorized);
  for (const fn of ['ensure_profile', 'hub_info']) {
    const wrong = await post(`/rest/v1/rpc/${fn}`, {}, bearer('not-a-real-session-token-at-all'));
    assert.equal(wrong.status, 401, fn);
    assert.deepEqual(wrong.json, unauthorized);
  }
  const s = await devLogin('Sid');
  const info = await post('/rest/v1/rpc/hub_info', {}, { authorization: `bearer ${s.access_token}` });
  assert.equal(info.status, 200, 'the scheme name is not case-sensitive');
});

test('unknown functions, internal helpers, admin tools and unknown argument names are a 404 PGRST202, like PostgREST', async () => {
  const s = await devLogin('Pat');
  await post('/rest/v1/rpc/ensure_profile', { p_pc_code: crypto.createHash('sha256').update('hub-server-test-pc:pat').digest('hex') }, bearer(s.access_token));
  await agreeTerms(s.access_token);
  for (const fn of ['no_such_function', '_me', '_pay', 'admin_ban_account', 'admin_unban_ip']) {
    const r = await post(`/rest/v1/rpc/${fn}`, {}, bearer(s.access_token));
    assert.equal(r.status, 404, fn);
    assert.deepEqual(r.json, { code: 'PGRST202', message: `Could not find the function public.${fn} in the schema cache`, details: null, hint: null });
    // Both apps turn this into "FastCompute is being updated" (an app newer than its hub).
    assert.equal(hubError(r.json.code, r.json.message, r.json.hint).hubOld, true);
  }
  const extra = await post('/rest/v1/rpc/list_ledger', { p_limit: 5, p_user: 'someone-else' }, bearer(s.access_token));
  assert.equal(extra.status, 404);
  assert.equal(extra.json.code, 'PGRST202');
  const ledger = await post('/rest/v1/rpc/list_ledger', { p_limit: 5 }, bearer(s.access_token));
  assert.equal(ledger.status, 200);
  assert.deepEqual(ledger.json.map((l) => [l.delta_micro, l.reason]), [[200_000_000, 'signup_bonus']]);

  const badName = await post('/rest/v1/rpc/list-ledger', {}, bearer(s.access_token));
  assert.equal(badName.status, 404);
  assert.deepEqual(badName.json, { message: 'not found' });
});

test('bad request bodies get PostgREST error codes; a function that fails gives its own words', async () => {
  const s = await devLogin('Bea');
  const auth = bearer(s.access_token);
  const broken = await post('/rest/v1/rpc/ensure_profile', '{"oops"', auth);
  assert.equal(broken.status, 400);
  assert.deepEqual(broken.json, { code: 'PGRST102', message: 'the request body is not valid JSON' });
  for (const body of ['[]', 'null', '"x"', '7']) {
    const r = await post('/rest/v1/rpc/ensure_profile', body, auth);
    assert.equal(r.status, 400, body);
    assert.deepEqual(r.json, { code: 'PGRST102', message: 'arguments must be a JSON object' });
  }
  const empty = await post('/rest/v1/rpc/ensure_profile', '', auth);
  assert.equal(empty.status, 200, 'an empty body means no arguments');

  const failed = await post('/rest/v1/rpc/submit_ticket', { p_kind: 'complaint', p_text: 'hello there' }, auth);
  assert.equal(failed.status, 400);
  assert.equal(failed.json.message, 'bad ticket kind');
  assert.match(failed.json.code, /^[0-9A-Z]{5}$/);
  assert.equal(failed.json.details, null);

  // A body over 1 MB is refused from its size alone, before it is read.
  const tooBig = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/rest/v1/rpc/ensure_profile`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'content-length': 2 * 1024 * 1024 },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.flushHeaders();
  });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.connection, 'close');
  assert.deepEqual(tooBig.json, { code: 'PGRST413', message: 'request body is too large' });
});

test('an app version the hub no longer serves is out of support (x-fastcompute-version)', async () => {
  const s = await devLogin('Olga');
  const call = (version) => post('/rest/v1/rpc/ensure_profile', {}, {
    ...bearer(s.access_token), 'x-fastcompute-version': version === undefined ? null : version,
  });
  await withVersions({ min: '0.0.1.4', latest: '0.0.1.5' }, async () => {
    for (const version of ['0.0.1.3', 'V0.0.1.2', undefined, 'not-a-version']) {
      const r = await call(version);
      assert.equal(r.status, 400, String(version));
      assert.equal(r.json.code, '42501');
      assert.match(r.json.message, /^This version of FastCompute \(V0\.0\.1\.[23]\) is out of support\. Please update to the newest version \(V0\.0\.1\.5\)/);
      assert.equal(hubError(r.json.code, r.json.message, r.json.hint).outOfSupport, true, 'the update popup shows');
    }
    for (const version of ['0.0.1.4', 'V0.0.1.4', '0.0.1.10', '0.1']) assert.equal((await call(version)).status, 200, version);
    // An out-of-support app can still ask what to update to.
    const info = await post('/rest/v1/rpc/hub_info', {}, { 'x-fastcompute-version': '0.0.1.3' });
    assert.equal(info.status, 200);
    assert.equal(info.json.latest, '0.0.1.5');
  });
});

test('the app and the hub agree on which of two 4-part versions is older', async () => {
  const pairs = [['0.0.1.9', '0.0.1.10'], ['0.0.2.0', '0.0.1.99'], ['0.0.1.4', '0.0.1.4'], ['V0.0.1.4', '0.0.1.4'],
    ['1.0.0.0', '0.9.9.9'], ['0.0.1.3', '0.0.1.4'], ['10.0.0.0', '9.99.99.99']];
  for (const [a, b] of pairs) {
    const { rows: [r] } = await hub.db.query('select _ver($1) < _ver($2) as older, _ver($1) = _ver($2) as same', [a, b]);
    assert.equal(r.older, compareVersions(a, b) < 0, `${a} < ${b}`);
    assert.equal(r.same, compareVersions(a, b) === 0, `${a} = ${b}`);
  }
});

test('versions with fewer parts compare the same in the app and the hub', async () => {
  for (const [a, b] of [['0.0.2', '0.0.2.0'], ['1', '1.0.0.0']]) {
    const { rows: [r] } = await hub.db.query('select _ver($1) < _ver($2) as older', [a, b]);
    assert.equal(r.older, compareVersions(a, b) < 0, `${a} < ${b}`);
  }
});

test('the hub sees the real internet address: x-forwarded-for can neither hide nor fake it', async (t) => {
  t.after(() => hub.db.query("delete from ip_bans where ip in ('127.0.0.1', '203.0.113.9')"));
  const s = await devLogin('Ivan');
  const call = (headers) => post('/rest/v1/rpc/ensure_profile', {}, { ...bearer(s.access_token), ...headers });
  assert.equal((await call({})).status, 200);

  await hub.db.query("insert into ip_bans (ip, offences, permanent) values ('127.0.0.1', 3, true)");
  for (const headers of [{}, { 'x-forwarded-for': '203.0.113.9' }, { 'x-forwarded-for': '203.0.113.9, 198.51.100.4' }]) {
    const r = await call(headers);
    assert.equal(r.status, 400, JSON.stringify(headers));
    assert.match(r.json.message, /^FastCompute is blocked on this internet connection permanently because of ad farming\./);
    assert.equal(hubError(r.json.code, r.json.message).blocked, 'ip');
  }
  const ws = await connect({ 'x-forwarded-for': '203.0.113.9' });
  await ws.send({ op: 'resume', token: s.access_token });
  assert.match((await ws.send({ op: 'rpc', fn: 'ensure_profile' })).error, /blocked on this internet connection/);
  ws.close();

  await hub.db.query("delete from ip_bans where ip = '127.0.0.1'");
  await hub.db.query("insert into ip_bans (ip, offences, permanent) values ('203.0.113.9', 3, true)");
  assert.equal((await call({ 'x-forwarded-for': '203.0.113.9' })).status, 200, "naming someone else's blocked address changes nothing");
});

test('a ticket records the app version the app says it is', async () => {
  const s = await devLogin('Tess');
  await post('/rest/v1/rpc/ensure_profile', {}, bearer(s.access_token));
  const send = (version) => post('/rest/v1/rpc/submit_ticket', { p_kind: 'problem', p_text: 'The app froze.', p_platform: 'phone' },
    { ...bearer(s.access_token), 'x-fastcompute-version': version });
  const a = await send('V0.0.2.0');
  assert.equal(a.status, 200, a.text);
  assert.match(a.json.ticket, /^FC-\d{6}$/);
  // An app that says nonsense counts as 0.0.1.3: the hub serves it here (min 0.0.1.3) to see what its ticket records.
  const b = await withVersions({ min: '0.0.1.3', latest: '0.0.1.7' }, () => send('banana'));
  assert.equal(b.status, 200, b.text);
  const { rows } = await hub.db.query('select code, app_version, platform, kind, text from support_tickets where user_id = $1 order by id', [s.user.id]);
  assert.deepEqual(rows.map((r) => [r.code, r.app_version, r.platform, r.kind, r.text]), [
    [a.json.ticket, '0.0.2.0', 'phone', 'problem', 'The app froze.'],
    [b.json.ticket, null, 'phone', 'problem', 'The app froze.'],
  ]);
});

test('usernames over HTTP (the phone app): set_public_name answers with the profile, refusals keep their plain words', async () => {
  const a = await devLogin('Uma');
  const b = await devLogin('Yara');
  for (const s of [a, b]) await post('/rest/v1/rpc/ensure_profile', {}, bearer(s.access_token));
  const set = (s, name) => post('/rest/v1/rpc/set_public_name', { p_name: name }, bearer(s.access_token));
  const ok = await set(a, 'Uma_Online');
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual([ok.json.id, ok.json.public_name], [a.user.id, 'Uma_Online']);
  for (const [name, words] of [['uma_ONLINE', 'That username is taken. Try another one.'],
    ['no spaces please', 'Use 3 to 20 letters, numbers or _ (no spaces).'], ['host_1234', 'Please pick a different username.']]) {
    const r = await set(b, name);
    assert.equal(r.status, 400, name);
    assert.equal(r.json.message, words);
  }
  assert.equal((await set(a, '')).json.public_name, null, 'turned off');
});

test('WebSocket: sign in, carry on from another connection, sign out', async () => {
  const c1 = await connect();
  const login = await c1.send({ op: 'login', mode: 'dev', name: 'Wanda' });
  assert.match(login.result.userId, UUID_RE);
  const { token, userId } = login.result;
  assert.equal((await c1.send({ op: 'rpc', fn: 'ensure_profile' })).result.id, userId);

  const c2 = await connect();
  assert.deepEqual((await c2.send({ op: 'resume', token })).result, { userId });
  assert.equal((await c2.send({ op: 'rpc', fn: 'ensure_profile', args: {} })).result.id, userId);
  assert.equal((await c2.send({ op: 'resume', token: 'x'.repeat(43) })).error, 'session expired, please sign in again');

  // HTTP and WebSocket share the sign-ins (the phone and the PC talk to the same hub).
  const viaHttp = await devLogin('Wanda');
  const c3 = await connect();
  assert.deepEqual((await c3.send({ op: 'resume', token: viaHttp.access_token })).result, { userId });
  assert.equal((await post('/rest/v1/rpc/ensure_profile', {}, bearer(token))).json.id, userId);

  assert.deepEqual((await c1.send({ op: 'logout', token })).result, {});
  assert.equal((await c1.send({ op: 'rpc', fn: 'ensure_profile' })).error, 'not signed in');
  const c4 = await connect();
  assert.equal((await c4.send({ op: 'resume', token })).error, 'session expired, please sign in again');
  assert.equal((await post('/rest/v1/rpc/ensure_profile', {}, bearer(token))).status, 401);
  for (const c of [c1, c2, c3, c4]) c.close();
});

test('WebSocket: signed out only hub_info works, and bad requests get clear answers', async () => {
  const c = await connect();
  const info = await c.send({ op: 'rpc', fn: 'hub_info', args: {} });
  assert.equal(info.result.support, SUPPORT);
  assert.equal((await c.send({ op: 'rpc', fn: 'ensure_profile' })).error, 'not signed in');
  assert.equal((await c.send({ op: 'dance' })).error, 'bad request');
  assert.equal((await c.send({ op: 'login', mode: 'magic' })).error, 'unknown sign-in mode');
  assert.equal((await c.send({ op: 'login', mode: 'dev', name: '<b>bold</b>' })).error, 'pick a simple name (letters and numbers)');
  await c.send({ op: 'login', mode: 'dev', name: 'Quinn' });
  assert.equal((await c.send({ op: 'rpc', fn: 'nope' })).error, 'unknown function nope');
  assert.equal((await c.send({ op: 'rpc', fn: 'list_ledger', args: { p_limit: 1, p_x: 2 } })).error, 'unknown argument p_x for list_ledger');

  const closed = new Promise((resolve) => c.ws.once('close', (code) => resolve(code)));
  c.ws.send('{not json');
  assert.equal(await closed, 1003);
});

test('WebSocket: a new inbox item is pushed only to that person, on every connection they have', async () => {
  const a1 = await connect();
  const { result: a } = await a1.send({ op: 'login', mode: 'dev', name: 'Nora' });
  await a1.send({ op: 'rpc', fn: 'ensure_profile' });
  const a2 = await connect();
  await a2.send({ op: 'resume', token: a.token });
  const b1 = await connect();
  await b1.send({ op: 'login', mode: 'dev', name: 'Omar' });
  await b1.send({ op: 'rpc', fn: 'ensure_profile' });

  await hub.db.query("insert into inbox (user_id, kind, payload) values ($1, 'rental_new', '{}')", [a.userId]);
  await until(() => a1.notes.length === 1 && a2.notes.length === 1, 5000, 'both of her connections to hear about it');
  assert.deepEqual(a1.notes[0], { op: 'notify', kind: 'inbox' });

  await a2.send({ op: 'logout' });
  await hub.db.query("insert into inbox (user_id, kind, payload) values ($1, 'rental_ended', '{}')", [a.userId]);
  await until(() => a1.notes.length === 2, 5000, 'the second item');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(a2.notes.length, 1, 'a signed-out connection hears nothing more');
  assert.equal(b1.notes.length, 0, 'someone else hears nothing');
  for (const c of [a1, a2, b1]) c.close();
});

test('WebSocket: the app version given when connecting applies to every call', async () => {
  await withVersions({ min: '0.0.1.4', latest: '0.0.1.5' }, async () => {
    const old = await connect({ 'x-fastcompute-version': '0.0.1.3' });
    assert.ok((await old.send({ op: 'login', mode: 'dev', name: 'Vic' })).result.token, 'signing in still works');
    const refused = await old.send({ op: 'rpc', fn: 'ensure_profile' });
    assert.match(refused.error, /is out of support/);
    assert.equal(hubError(null, refused.error).outOfSupport, true);
    assert.equal((await old.send({ op: 'rpc', fn: 'hub_info' })).result.latest, '0.0.1.5');

    const fresh = await connect({ 'x-fastcompute-version': '0.0.1.4', 'x-fastcompute-platform': 'pc' });
    await fresh.send({ op: 'login', mode: 'dev', name: 'Vic' });
    assert.ok((await fresh.send({ op: 'rpc', fn: 'ensure_profile' })).result.id);
    old.close();
    fresh.close();
  });
});
