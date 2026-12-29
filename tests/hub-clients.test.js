'use strict';
// Both hub clients the PC app uses: LocalHubClient (WebSocket, the local test hub) and SupabaseHubClient (the real
// supabase-js library, here against a small fake Supabase server). Sign-in renewal, kept sign-ins that ended versus
// being offline, reconnecting, timeouts, the app-version header, and the hub's own words for bans and old apps.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { startHub } = require('../hub-local/server');
const { LocalHubClient } = require('../engine/hub/local-client');
const { SupabaseHubClient } = require('../engine/hub/supabase-client');
const { defaultRoot } = require('../engine/profile');
const { APP_VERSION } = require('../engine/version');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UPDATING = 'FastCompute is being updated. Please try again in a few minutes.';
const TEST_ROOT = path.join(defaultRoot(), 'test');

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

// A port nothing listens on.
async function deadPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function localClient(url, t) {
  const c = new LocalHubClient({ url });
  c.on('session-expired', () => {});
  t.after(() => c.close());
  return c;
}

// ---------------------------------------------------------------- LocalHubClient

let hub;
test.before(async () => {
  hub = await startHub({ port: 0, dataDir: null });
});
test.after(async () => {
  await hub?.close();
});

test('local hub client: signed out it can only ask hub_info; signed in it calls the hub; sign-out forgets the session', async (t) => {
  const c = localClient(hub.url, t);
  c.start(null);
  await c.whenReady(10000);
  const info = await c.info();
  const { rows: [meta] } = await hub.db.query('select hub_version from hub_meta');
  assert.equal(info.hub, meta.hub_version);
  await assert.rejects(c.rpc('ensure_profile'), { message: 'please sign in first' });

  const { userId } = await c.login({ mode: 'dev', name: 'Lena' });
  assert.equal(c.userId, userId);
  assert.equal((await c.rpc('ensure_profile')).id, userId);
  assert.deepEqual(await c.exportSession(), c.session());
  const kept = c.session();
  assert.ok(kept.token.length >= 40);

  await c.logout();
  assert.equal(c.session(), null);
  assert.equal(c.userId, null);
  await assert.rejects(c.rpc('ensure_profile'), { message: 'please sign in first' });
  await assert.rejects(c.importSession(kept), (e) => e.needsSignIn === true && /session expired/.test(e.message),
    'signing out ended that sign-in at the hub');
  await assert.rejects(c.importSession(null), (e) => e.needsSignIn === true);
});

test('local hub client: after the hub restarts it reconnects by itself and carries on, or says the sign-in ended', async (t) => {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(TEST_ROOT, 'hub-restart-'));
  let own = await startHub({ port: 0, dataDir });
  const port = own.port;
  t.after(async () => {
    await own?.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const c = localClient(own.url, t);
  const status = [];
  const expired = [];
  c.on('status', (up) => status.push(up));
  c.on('session-expired', (e) => expired.push(e.message));
  c.start(null);
  await c.whenReady(10000);
  const { userId } = await c.login({ mode: 'dev', name: 'Remy' });
  await c.rpc('ensure_profile');

  await own.close();
  own = null;
  await until(() => status.includes(false), 5000, 'the client to notice');
  await assert.rejects(c.send({ op: 'rpc', fn: 'hub_info' }), { message: 'not connected to the hub' });
  own = await startHub({ port, dataDir }); // same data: the sign-in is still known
  await until(() => c.ready, 30000, 'the client to reconnect');
  assert.equal(c.userId, userId);
  assert.equal((await c.rpc('ensure_profile')).id, userId);
  assert.deepEqual(expired, []);

  await own.close();
  own = await startHub({ port, dataDir: null }); // a hub that never heard of this sign-in
  await until(() => expired.length === 1, 30000, 'the sign-in to be reported as ended');
  assert.match(expired[0], /session expired/);
  assert.equal(c.userId, null);
  assert.equal(c.session(), null);
  await until(() => c.ready, 5000, 'ready signed out');
  assert.ok((await c.info()).hub, 'signed out, it still works');
});

test('local hub client: a silent hub times out, a dropped connection fails waiting calls at once, and the app version is sent', async (t) => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  t.after(() => new Promise((r) => {
    for (const ws of wss.clients) ws.terminate();
    wss.close(r);
  }));
  const seen = [];
  wss.on('connection', (ws, req) => seen.push({ ws, headers: req.headers }));
  const c = localClient(`ws://127.0.0.1:${wss.address().port}`, t);
  c.start(null);
  await c.whenReady(5000);
  assert.equal(seen[0].headers['x-fastcompute-version'], APP_VERSION);
  assert.equal(seen[0].headers['x-fastcompute-platform'], 'pc');

  const started = Date.now();
  await assert.rejects(c.send({ op: 'rpc', fn: 'hub_info' }, 200), { message: 'the hub did not answer in time' });
  assert.ok(Date.now() - started < 2000);
  assert.equal(c.pending.size, 0, 'a timed-out call is forgotten');

  const waiting = c.send({ op: 'rpc', fn: 'hub_info' }, 60000);
  seen[0].ws.terminate();
  await assert.rejects(waiting, { message: 'lost connection to the hub' });
  assert.equal(c.pending.size, 0);
  await until(() => seen.length === 2 && c.ready, 10000, 'a new connection');
  assert.equal(seen[1].headers['x-fastcompute-version'], APP_VERSION);
});

test('local hub client offline: waiting gives up with a clear message, and a closed client stops trying', async (t) => {
  const port = await deadPort();
  const url = `ws://127.0.0.1:${port}`;
  const c = localClient(url, t);
  c.start({ token: 'kept-token-from-last-time' });
  await assert.rejects(c.whenReady(300), { message: `can't reach the hub at ${url}` });
  await assert.rejects(c.send({ op: 'rpc', fn: 'hub_info' }), { message: 'not connected to the hub' });
  await c.logout(); // signing out offline still forgets the sign-in here
  assert.equal(c.session(), null);
  c.close();

  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  let connections = 0;
  wss.on('connection', () => connections++);
  await sleep(1500);
  await new Promise((r) => wss.close(r));
  assert.equal(connections, 0, 'a closed client never connects again');
});

test("local hub client: the hub's words for old apps, bans and blocked connections reach the app with their flags", async (t) => {
  const c = localClient(hub.url, t);
  c.start(null);
  await c.whenReady(10000);
  const { userId } = await c.login({ mode: 'dev', name: 'Flag' });
  await c.rpc('ensure_profile');
  const { rows: [meta] } = await hub.db.query('select min_app, latest_app from hub_meta');
  const restore = async () => {
    await hub.db.query('update hub_meta set min_app = $1, latest_app = $2', [meta.min_app, meta.latest_app]);
    await hub.db.query('update profiles set banned_at = null, ban_reason = null where id = $1', [userId]);
    await hub.db.query("delete from ip_bans where ip = '127.0.0.1'");
  };
  t.after(restore);

  await hub.db.query("update hub_meta set min_app = '99.0.0.0', latest_app = '99.0.0.1'");
  await assert.rejects(c.rpc('ensure_profile'), (e) => e.outOfSupport === true && /\(V99\.0\.0\.1\)/.test(e.message));
  assert.equal((await c.info()).latest, '99.0.0.1', 'an app that is out of support can still see what to update to');
  await restore();

  await hub.db.query("update profiles set banned_at = now(), ban_reason = 'ad farming' where id = $1", [userId]);
  await assert.rejects(c.rpc('ensure_profile'), (e) => e.blocked === 'account' && /banned from FastCompute for ad farming/.test(e.message));
  await restore();

  const { rows: cols } = await hub.db.query("select 1 from information_schema.columns where table_name = 'profiles' and column_name = 'ban_until'");
  if (cols.length) { // hub v9: an account blocked for a while
    await hub.db.query("update profiles set ban_until = now() + interval '90 days', ban_reason = 'ad farming' where id = $1", [userId]);
    await assert.rejects(c.rpc('ensure_profile'), (e) => e.blocked === 'account');
    await hub.db.query('update profiles set ban_until = null where id = $1', [userId]);
  }

  await hub.db.query("insert into ip_bans (ip, offences, blocked_until) values ('127.0.0.1', 2, now() + interval '90 days')");
  await assert.rejects(c.rpc('ensure_profile'), (e) => e.blocked === 'ip' && /blocked on this internet connection until/.test(e.message));
  await hub.db.query("update ip_bans set permanent = true where ip = '127.0.0.1'");
  await assert.rejects(c.rpc('ensure_profile'), (e) => e.blocked === 'ip' && /permanently/.test(e.message));
  await restore();

  // A hub from before a function existed: "FastCompute is being updated".
  await hub.db.query('alter function public.list_trust_events(int) rename to list_trust_events_gone');
  await hub.db.loadApi();
  try {
    await assert.rejects(c.rpc('list_trust_events', { p_limit: 5 }), (e) => e.hubOld === true && e.message === UPDATING);
  } finally {
    await hub.db.query('alter function public.list_trust_events_gone(int) rename to list_trust_events');
    await hub.db.loadApi();
  }
  assert.ok(Array.isArray(await c.rpc('list_trust_events', { p_limit: 5 })));
});

test('local hub client: a version too old to rent or share gets the hub\'s hint and words; turning a share off still works', async (t) => {
  const c = localClient(hub.url, t);
  c.start(null);
  await c.whenReady(10000);
  await c.login({ mode: 'dev', name: 'Vera' });
  await c.rpc('ensure_profile');
  const dev = await c.rpc('register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: 'vera-pc', p_info: {} });
  const { rows: [meta] } = await hub.db.query('select active_min_app, latest_app from hub_meta');
  t.after(() => hub.db.query('update hub_meta set active_min_app = $1, latest_app = $2', [meta.active_min_app, meta.latest_app]));
  await hub.db.query("update hub_meta set active_min_app = '99.0.0.0', latest_app = '99.0.0.1'");

  const words = `This version of FastCompute (V${APP_VERSION}) can't rent or share any more. Please update to V99.0.0.1 to rent and share again.`;
  const share = { p_device: dev.id, p_kind: 'storage', p_active: true, p_cap: { gb: 5 }, p_prices: { gb: 1_000_000 }, p_internet: true };
  // The hint comes along over the WebSocket (like Supabase's), and the app reads it.
  await assert.rejects(c.send({ op: 'rpc', fn: 'upsert_offer', args: share }), (e) => e.hint === 'too_old_to_rent_share' && e.message === words);
  await assert.rejects(c.rpc('upsert_offer', share), (e) => e.tooOldToRentShare === true && !e.outOfSupport && e.message === words);
  assert.equal((await c.info()).active_min, '99.0.0.0', 'hub_info says the oldest version that may rent and share');
  // Everything else still works, also turning a share off.
  assert.equal((await c.rpc('ensure_profile')).id, c.userId);
  await c.rpc('upsert_offer', { ...share, p_active: false });
  const { rows: [offer] } = await hub.db.query('select active from offers where device_id = $1', [dev.id]);
  assert.equal(offer.active, false);
});

// ---------------------------------------------------------------- SupabaseHubClient

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

// The parts of Supabase the client uses: refresh-token sign-in renewal (each refresh token works once), /user,
// sign-out, and /rest/v1/rpc/<fn>. rpc answers come from `handlers[fn](uid, body, req)` -> [status, json].
async function fakeSupabase() {
  const users = new Map();
  const access = new Map(); // access token -> user id
  const refresh = new Map(); // refresh token -> user id
  const requests = [];
  const handlers = {};
  const silent = new Map(); // path -> 'never' (no answer at all) or 'halfway' (the answer starts, but never ends)
  const now = () => Math.floor(Date.now() / 1000);
  const user = (id) => ({ id, aud: 'authenticated', role: 'authenticated', email: users.get(id), app_metadata: {}, user_metadata: {} });
  const accessToken = (id, ttl) => {
    const token = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: id, exp: now() + ttl, aud: 'authenticated', role: 'authenticated' })}`
      + `.${crypto.randomBytes(16).toString('base64url')}`;
    access.set(token, id);
    return token;
  };
  const session = (id, ttl = 3600) => {
    const r = crypto.randomBytes(9).toString('hex');
    refresh.set(r, id);
    return { access_token: accessToken(id, ttl), refresh_token: r, token_type: 'bearer', expires_in: ttl, expires_at: now() + ttl, user: user(id) };
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : {};
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || null;
      requests.push({ method: req.method, path: url.pathname, query: url.search, auth, headers: req.headers, body });
      const send = (status, json) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? '' : JSON.stringify(json));
      };
      if (silent.has(url.pathname)) {
        if (silent.get(url.pathname) === 'halfway') res.writeHead(200, { 'content-type': 'application/json' }).write('{"id":');
        return undefined;
      }
      const uidOf = (token) => {
        const id = access.get(token);
        if (!id) return null;
        const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
        return exp > now() ? id : null;
      };
      if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
        const id = refresh.get(body.refresh_token);
        if (!id) return send(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token: Already Used' });
        refresh.delete(body.refresh_token);
        return send(200, session(id));
      }
      if (url.pathname === '/auth/v1/user') {
        const id = uidOf(auth);
        return id ? send(200, user(id)) : send(401, { code: 401, msg: 'invalid JWT: unable to parse or verify signature' });
      }
      if (url.pathname === '/auth/v1/logout') {
        if (access.has(auth)) access.delete(auth);
        return send(204);
      }
      const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname);
      if (rpc && handlers[rpc[1]]) {
        const id = auth && auth !== req.headers.apikey ? uidOf(auth) : null;
        if (auth && auth !== req.headers.apikey && !id) return send(401, { code: 'PGRST301', message: 'JWT expired', details: null, hint: null });
        const [status, json] = handlers[rpc[1]](id, body, req);
        return send(status, json);
      }
      return send(404, { code: 'PGRST202', message: `Could not find the function public.${rpc?.[1]} in the schema cache`, details: null, hint: null });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    handlers,
    silent,
    addUser(id, email) {
      users.set(id, email);
      return id;
    },
    session,
    knowsRefresh: (r) => refresh.has(r),
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

function supabaseClient(url, t, options = {}) {
  const saved = { value: {} };
  const c = new SupabaseHubClient({ url, anonKey: 'anon-key', store: { get: () => saved.value, set: (v) => { saved.value = JSON.parse(JSON.stringify(v)); } }, ...options });
  c.subscribe = () => {}; // no realtime inbox in these tests
  c.events = { changed: [], expired: [] };
  c.on('session-changed', (s) => c.events.changed.push(s));
  c.on('session-expired', (e) => c.events.expired.push(e.message));
  c.saved = saved;
  c.start();
  t.after(() => c.client?.auth.stopAutoRefresh());
  return c;
}

const storedSession = (c) => {
  const raw = Object.entries(c.saved.value).find(([k]) => /^sb-.*-auth-token$/.test(k))?.[1];
  return raw ? JSON.parse(raw) : null;
};

test('Supabase client: a kept sign-in about to run out is renewed before a call, and the new tokens are passed on', async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'renew@example.com');
  sb.handlers.ensure_profile = (id) => [200, { id }];
  const c = supabaseClient(sb.url, t);
  await c.whenReady(5000);

  const kept = sb.session(uid, 60); // 1 minute left: supabase-js renews within 90 seconds of the end
  assert.deepEqual(await c.importSession({ access_token: kept.access_token, refresh_token: kept.refresh_token }), { userId: uid });
  assert.equal(c.userId, uid);
  const p = await c.rpc('ensure_profile');
  assert.equal(p.id, uid);

  const call = sb.requests.findLast((r) => r.path === '/rest/v1/rpc/ensure_profile');
  assert.notEqual(call.auth, kept.access_token, 'the call used the renewed sign-in');
  assert.ok(sb.requests.some((r) => r.path === '/auth/v1/token' && r.body.refresh_token === kept.refresh_token));
  assert.equal(sb.knowsRefresh(kept.refresh_token), false, 'the old refresh token is used up');
  const last = c.events.changed.at(-1);
  assert.equal(last.user_id, uid);
  assert.notEqual(last.refresh_token, kept.refresh_token, 'the engine is told the new refresh token (the old one stopped working)');
  assert.equal(last.access_token, call.auth);
  assert.equal((await c.exportSession()).refresh_token, last.refresh_token);
  assert.equal(storedSession(c).refresh_token, last.refresh_token, 'the renewed sign-in is what gets saved');
  assert.deepEqual(c.events.expired, []);
});

test('Supabase client: a kept sign-in that ended needs a new sign-in; an unreachable hub does not', async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'ended@example.com');
  const c = supabaseClient(sb.url, t);
  await c.whenReady(5000);

  const ended = sb.session(uid, -60); // expired, and its refresh token is then used elsewhere
  await sb.session(uid); // (another sign-in of the same person stays valid)
  await fetch(`${sb.url}/auth/v1/token?grant_type=refresh_token`, { method: 'POST', body: JSON.stringify({ refresh_token: ended.refresh_token }) });
  await assert.rejects(c.importSession({ access_token: ended.access_token, refresh_token: ended.refresh_token }),
    (e) => e.needsSignIn === true && /Already Used/.test(e.message));
  assert.equal(c.userId, null);
  await sleep(100);
  assert.deepEqual(c.events.expired, [], 'a failed switch is not reported as the current sign-in ending');
  await assert.rejects(c.importSession({ access_token: 'a' }), (e) => e.needsSignIn === true);

  const down = supabaseClient(`http://127.0.0.1:${await deadPort()}`, t);
  await down.whenReady(5000);
  const fine = sb.session(uid);
  await assert.rejects(down.importSession({ access_token: fine.access_token, refresh_token: fine.refresh_token }),
    (e) => e.needsSignIn === false, 'offline: the kept account stays on this PC');
  assert.deepEqual(down.events.expired, []);
});

test("Supabase client: hub errors keep their meaning, signed out only hub_info works, and every call says the app's version", async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'errors@example.com');
  sb.handlers.hub_info = () => [200, { hub: 9, latest: '0.0.1.5', min: '0.0.1.4', support: 'Support.FastCompute@gmail.com' }];
  sb.handlers.old_app = () => [400, {
    code: '42501', message: 'This version of FastCompute (V0.0.1.3) is out of support. Please update to the newest version (V0.0.1.5) to keep using FastCompute: x',
    details: null, hint: 'out_of_support',
  }];
  sb.handlers.banned = () => [400, { code: '42501', message: 'This Google account is banned from FastCompute for ad farming. Write to x.', details: null, hint: null }];
  sb.handlers.plain = () => [400, { code: 'P0001', message: 'No host has that much free right now.', details: null, hint: null }];
  const c = supabaseClient(sb.url, t);
  await c.whenReady(5000);

  assert.equal((await c.info()).latest, '0.0.1.5');
  const asked = sb.requests.findLast((r) => r.path === '/rest/v1/rpc/hub_info');
  assert.equal(asked.headers.apikey, 'anon-key');
  assert.equal(asked.headers['x-fastcompute-version'], APP_VERSION);
  assert.equal(asked.headers['x-fastcompute-platform'], 'pc');
  const before = sb.requests.length;
  await assert.rejects(c.rpc('plain'), { message: 'please sign in first' });
  assert.equal(sb.requests.length, before, 'nothing is sent signed out');

  const s = sb.session(uid);
  await c.importSession({ access_token: s.access_token, refresh_token: s.refresh_token });
  await assert.rejects(c.rpc('old_app'), (e) => e.outOfSupport === true && /\(V0\.0\.1\.5\)/.test(e.message));
  await assert.rejects(c.rpc('banned'), (e) => e.blocked === 'account');
  await assert.rejects(c.rpc('plain'), (e) => e.message === 'No host has that much free right now.' && e.code === 'P0001' && !e.hubOld);
  await assert.rejects(c.rpc('function_from_the_future'), (e) => e.hubOld === true && e.message === UPDATING);
  const signedIn = sb.requests.findLast((r) => r.path === '/rest/v1/rpc/banned');
  assert.equal(signedIn.auth, s.access_token);
  assert.equal(signedIn.headers['x-fastcompute-version'], APP_VERSION);
});

test("Supabase client: signing out ends only this PC's sign-in, and forgets it even when the hub can't be reached", async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'bye@example.com');
  const c = supabaseClient(sb.url, t);
  await c.whenReady(5000);
  const s = sb.session(uid);
  await c.importSession({ access_token: s.access_token, refresh_token: s.refresh_token });
  assert.ok(storedSession(c));
  await c.logout();
  const out = sb.requests.findLast((r) => r.path === '/auth/v1/logout');
  assert.equal(out.query, '?scope=local', 'never scope=global: that would sign the phone and other PCs out');
  assert.equal(out.auth, s.access_token);
  assert.equal(storedSession(c), null);
  assert.equal(c.userId, null);
  assert.deepEqual(c.events.expired, [], 'signing out on purpose is not a lost session');

  const s2 = sb.session(uid);
  await c.importSession({ access_token: s2.access_token, refresh_token: s2.refresh_token });
  await sb.close();
  await c.logout();
  assert.equal(storedSession(c), null, 'offline sign-out still forgets the sign-in on this PC');
  assert.equal(c.userId, null);
  assert.deepEqual(c.events.expired, []);
});

test('Supabase client: removing a kept account ends that sign-in at the hub, best effort', async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'gone@example.com');
  const c = supabaseClient(sb.url, t);
  const logouts = () => sb.requests.filter((r) => r.path === '/auth/v1/logout');

  const fresh = sb.session(uid);
  await c.revokeSession(fresh);
  assert.deepEqual(logouts().map((r) => [r.query, r.auth]), [['?scope=local', fresh.access_token]]);
  assert.ok(!sb.requests.some((r) => r.path === '/auth/v1/token'), 'a fresh sign-in is ended directly');

  const old = sb.session(uid, -10);
  await c.revokeSession(old);
  const renewed = sb.requests.find((r) => r.path === '/auth/v1/token');
  assert.equal(renewed.body.refresh_token, old.refresh_token);
  assert.equal(logouts().length, 2);
  assert.notEqual(logouts()[1].auth, old.access_token, 'an expired sign-in is renewed first, then ended');

  await c.revokeSession({ access_token: old.access_token, refresh_token: 'used-up-token' });
  assert.equal(logouts().length, 2, 'a sign-in that already ended needs nothing more');
  await c.revokeSession({});
  await c.revokeSession(null);
  const before = sb.requests.length;
  await c.revokeSession({ refresh_token: 'x' });
  assert.equal(sb.requests.length, before + 1);

  await sb.close();
  await c.revokeSession(sb.session(uid)); // the hub can't be reached: never throws
});

test('Supabase client: a call the hub refuses as expired is renewed and tried once more', async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'skew@example.com');
  let refuse = 1;
  sb.handlers.ensure_profile = (id) => {
    if (refuse-- > 0) return [401, { code: 'PGRST301', message: 'JWT expired', details: null, hint: null }];
    return [200, { id }];
  };
  const c = supabaseClient(sb.url, t);
  await c.whenReady(5000);
  const s = sb.session(uid);
  await c.importSession({ access_token: s.access_token, refresh_token: s.refresh_token });
  assert.equal((await c.rpc('ensure_profile')).id, uid);
});

test('Supabase client: a call the database stopped for getting in the way of another one is sent again, at most twice', async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'busy@example.com');
  let collisions = 1;
  sb.handlers.end_rental = () => (collisions-- > 0
    ? [500, { code: '40P01', message: 'deadlock detected', details: 'Process 1 waits for ShareLock', hint: 'See server log' }]
    : [200, { ok: true }]);
  const c = supabaseClient(sb.url, t);
  await c.whenReady(5000);
  const s = sb.session(uid);
  await c.importSession({ access_token: s.access_token, refresh_token: s.refresh_token });
  const sent = () => sb.requests.filter((r) => r.path === '/rest/v1/rpc/end_rental').length;

  assert.deepEqual(await c.rpc('end_rental'), { ok: true }, 'Stop works although the first try was stopped');
  assert.equal(sent(), 2);
  collisions = 99;
  await assert.rejects(c.rpc('end_rental'), { message: 'the hub is very busy, please try again' });
  assert.equal(sent(), 2 + 3, 'it does not go on for ever');
});

const NO_ANSWER = 'the hub did not answer in time';

test('Supabase client: calls to a hub that never answers end in time, and are never sent twice', { timeout: 20000 }, async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'silent@example.com');
  const c = supabaseClient(sb.url, t, { timeoutMs: 300 });
  await c.whenReady(5000);
  const s = sb.session(uid);
  await c.importSession({ access_token: s.access_token, refresh_token: s.refresh_token });
  sb.handlers.upsert_offer = () => [200, { ok: true }];

  sb.silent.set('/rest/v1/rpc/upsert_offer', 'never').set('/rest/v1/rpc/hub_info', 'halfway');
  await assert.rejects(c.rpc('upsert_offer'), { message: NO_ANSWER });
  await assert.rejects(c.info(), { message: NO_ANSWER }, 'an answer that stops halfway counts too');
  await sleep(1500); // (supabase-js asks again after a second, if it does)
  const sent = (fn) => sb.requests.filter((r) => r.path === `/rest/v1/rpc/${fn}`).length;
  assert.deepEqual([sent('upsert_offer'), sent('hub_info')], [1, 1]);

  sb.silent.clear();
  assert.deepEqual(await c.rpc('upsert_offer'), { ok: true });
});

test('Supabase client: a sign-in that a silent hub does not renew is kept, and counts as offline', { timeout: 20000 }, async (t) => {
  const sb = await fakeSupabase();
  t.after(() => sb.close());
  const uid = sb.addUser(crypto.randomUUID(), 'patient@example.com');
  const c = supabaseClient(sb.url, t, { timeoutMs: 300 });
  await c.whenReady(5000);
  const s = sb.session(uid);
  await c.importSession({ access_token: s.access_token, refresh_token: s.refresh_token });

  const { now } = Date;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  const renewals = () => sb.requests.filter((r) => r.path === '/auth/v1/token').length;
  // supabase-js goes on trying to renew for 30 seconds: the clock jumps ahead, so the test needn't wait that long.
  const failsToRenew = async (promise, check) => {
    const before = renewals();
    const failed = assert.rejects(promise, check);
    await until(() => renewals() > before, 5000, 'a try to renew the sign-in');
    ahead += 31_000;
    await failed;
  };

  sb.silent.set('/auth/v1/token', 'never');
  const other = sb.session(uid, -60);
  await failsToRenew(c.importSession({ access_token: other.access_token, refresh_token: other.refresh_token }),
    (e) => e.needsSignIn === false && e.message === NO_ANSWER);

  sb.handlers.ensure_profile = () => [401, { code: 'PGRST301', message: 'JWT expired', details: null, hint: null }];
  await failsToRenew(c.rpc('ensure_profile'), { message: NO_ANSWER }); // (this PC's clock runs slow: only the hub knows)

  sb.handlers.ensure_profile = (id) => [200, { id }];
  const sent = () => sb.requests.filter((r) => r.path === '/rest/v1/rpc/ensure_profile').length;
  const sentBefore = sent();
  ahead += 2 * 3600_000; // now this PC knows it too
  await failsToRenew(c.rpc('ensure_profile'), { message: NO_ANSWER });
  assert.equal(sent(), sentBefore, 'not sent as if nobody were signed in');
  assert.deepEqual(c.events.expired, []);
  assert.equal(c.userId, uid);
  assert.equal(storedSession(c).refresh_token, s.refresh_token);

  sb.silent.clear();
  ahead += 61_000; // (supabase-js waits a minute after a failed renewal)
  assert.equal((await c.rpc('ensure_profile')).id, uid, 'the hub answers again: it goes on with the same sign-in');
});
