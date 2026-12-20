'use strict';
// Dev runs keep dependencies outside the repo (see scripts/dev.mjs). Electron utility processes ignore
// NODE_PATH at startup, so load it explicitly.
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
// Local test hub: the same database logic as Supabase, running on this PC, so two FastCompute
// apps can be tested together without a cloud project.
//
//   node scripts/dev.mjs hub [--port 8787] [--host 127.0.0.1] [--data <folder>] [--memory]
//                            [--google-client-id <id>]...
//
// Protocol (JSON over WebSocket):
//   -> { id, op: 'login', mode: 'dev', name }            <- { id, result: { token, userId } }
//   -> { id, op: 'login', mode: 'google', idToken }      <- { id, result: { token, userId } }
//   -> { id, op: 'resume', token }                       <- { id, result: { userId } }
//   -> { id, op: 'logout' }                              <- { id, result: {} }
//   -> { id, op: 'rpc', fn, args }                       <- { id, result } | { id, error }   (signed out: hub_info only)
//   <- { op: 'notify', kind: 'inbox' }                   (new inbox item for this user)
//   <- { op: 'notify', kind: 'relay' }                   (a relay connection setup message for one of this user's PCs)
//
// Small HTTP facade shaped like Supabase (for the Android app and other HTTP-only clients):
//   POST /auth/v1/dev-login                 { name }                       -> session
//   POST /auth/v1/token?grant_type=id_token { provider: 'google', id_token, nonce } -> session
//   POST /auth/v1/token?grant_type=refresh_token { refresh_token }         -> session (same token)
//   POST /rest/v1/rpc/<fn>   Authorization: Bearer <access_token>, JSON body = named arguments
//   session = { access_token, refresh_token, token_type, expires_in, expires_at, user: { id } }
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { HubDb } = require('./db');
const { verifyGoogleIdToken } = require('./google');

const MAX_BODY = 1 << 20;
const SESSION_SECONDS = 30 * 24 * 3600;

class HttpError extends Error {
  constructor(status, body) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body === undefined ? null : body, (k, v) => (typeof v === 'bigint' ? Number(v) : v));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

// The headers hub functions see, like behind Supabase's proxy: the real socket address is added at the END of
// x-forwarded-for (a client can only put things before it), plus the app version the client says it is (null when it
// does not say: such an app counts as 0.0.1.3).
function callHeaders(req) {
  const ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const fwd = String(req.headers['x-forwarded-for'] || '').trim();
  const out = { 'x-forwarded-for': fwd && ip ? `${fwd}, ${ip}` : fwd || ip };
  const version = req.headers['x-fastcompute-version'];
  out['x-fastcompute-version'] = typeof version === 'string' && version.length <= 20 ? version : null;
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, { code: 'PGRST413', message: 'request body is too large' });
    if (Number(req.headers['content-length'] || 0) > MAX_BODY) {
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        failed = true;
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, { code: 'PGRST102', message: 'the request body is not valid JSON' }));
      }
    });
    req.on('error', (e) => {
      if (!failed) reject(e);
    });
  });
}

function jwtClaims(jwt) {
  try {
    return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

async function startHub({ port = 8787, host = '127.0.0.1', dataDir = null, googleClientIds = [], log = () => {} } = {}) {
  const db = await HubDb.open(dataDir);
  const sockets = new Map(); // userId -> Set<WebSocket>

  const attach = (ws, uid) => {
    if (ws.uid) sockets.get(ws.uid)?.delete(ws);
    ws.uid = uid;
    if (!sockets.has(uid)) sockets.set(uid, new Set());
    sockets.get(uid).add(ws);
  };
  const detach = (ws) => {
    if (ws.uid) sockets.get(ws.uid)?.delete(ws);
    ws.uid = null;
  };

  // Shared by the WebSocket and HTTP sign-in paths.
  async function devUser(rawName) {
    const name = String(rawName || '').trim().slice(0, 40);
    if (!/^[\p{L}\p{N} ._-]{1,40}$/u.test(name)) throw new Error('pick a simple name (letters and numbers)');
    // Letters of every language stay in the account key, so "Zoë" and "Zoé" (or 李 and 王) are different people.
    const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-');
    return db.upsertUser({ provider: 'dev', sub: slug, email: `${slug}@local.test`, meta: { full_name: name } });
  }

  async function googleUser(idToken) {
    const g = await verifyGoogleIdToken(idToken, googleClientIds);
    return db.upsertUser({
      provider: 'google', sub: g.sub, email: g.email, meta: { full_name: g.name, avatar_url: g.picture },
    });
  }

  async function handle(ws, msg) {
    switch (msg.op) {
      case 'login': {
        let uid;
        if (msg.mode === 'dev') {
          uid = await devUser(msg.name);
        } else if (msg.mode === 'google') {
          uid = await googleUser(msg.idToken);
        } else {
          throw new Error('unknown sign-in mode');
        }
        const token = await db.createSession(uid);
        attach(ws, uid);
        log(`login ${msg.mode} -> ${uid}`);
        return { token, userId: uid };
      }
      case 'resume': {
        const uid = await db.resolveSession(msg.token);
        if (!uid) throw new Error('session expired, please sign in again');
        attach(ws, uid);
        return { userId: uid };
      }
      case 'logout':
        if (msg.token) await db.deleteSession(msg.token);
        detach(ws);
        return {};
      case 'rpc':
        if (!ws.uid && !db.anonApi.has(String(msg.fn))) throw new Error('not signed in');
        return db.call(ws.uid, String(msg.fn), msg.args || {}, ws.callHeaders);
      default:
        throw new Error('bad request');
    }
  }

  const sessionBody = (token, uid) => ({
    access_token: token,
    refresh_token: token,
    token_type: 'bearer',
    expires_in: SESSION_SECONDS,
    expires_at: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
    user: { id: uid },
  });
  const authError = (status, message) => new HttpError(status, { error: 'invalid_grant', error_description: message, message });

  async function handleAuth(req, url) {
    const body = await readJsonBody(req);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw authError(400, 'bad request');
    if (url.pathname === '/auth/v1/dev-login') {
      let uid;
      try {
        uid = await devUser(body.name);
      } catch (e) {
        throw authError(400, e.message);
      }
      log(`http login dev -> ${uid}`);
      return sessionBody(await db.createSession(uid), uid);
    }
    const grant = url.searchParams.get('grant_type');
    if (grant === 'id_token') {
      if (body.provider !== 'google') throw authError(400, 'only Google sign-in is supported');
      // Like Supabase: the app sends the raw nonce, the Google token carries its SHA-256 (hex).
      // (Checked before Google verifies the token; a forged token still fails verification below.)
      const claimed = jwtClaims(body.id_token).nonce;
      const nonce = typeof body.nonce === 'string' ? body.nonce : '';
      if (Boolean(claimed) !== Boolean(nonce)) throw authError(400, 'Passed nonce and nonce in id_token should either both exist or not.');
      if (claimed && crypto.createHash('sha256').update(nonce).digest('hex') !== claimed) throw authError(400, 'Nonces mismatch');
      let uid;
      try {
        uid = await googleUser(body.id_token);
      } catch (e) {
        throw authError(400, e.message);
      }
      log(`http login google -> ${uid}`);
      return sessionBody(await db.createSession(uid), uid);
    }
    if (grant === 'refresh_token') {
      const token = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      const uid = await db.resolveSession(token);
      if (!uid) throw authError(401, 'session expired, please sign in again');
      return sessionBody(token, uid);
    }
    throw authError(400, 'unsupported grant_type');
  }

  async function handleRpc(req, fn) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    const uid = m ? await db.resolveSession(m[1]) : null;
    if (!uid && (m || !db.anonApi.has(fn))) throw new HttpError(401, { code: 'PGRST301', message: 'not signed in or the session expired' });
    const args = await readJsonBody(req);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new HttpError(400, { code: 'PGRST102', message: 'arguments must be a JSON object' });
    }
    // Like PostgREST: a missing function (or one without these argument names) is a 404 PGRST202.
    const params = db.api.get(fn);
    const known = new Set((params || []).map((p) => p.name));
    if (!params || Object.keys(args).some((k) => !known.has(k))) {
      throw new HttpError(404, {
        code: 'PGRST202', message: `Could not find the function public.${fn} in the schema cache`, details: null, hint: null,
      });
    }
    try {
      return await db.call(uid, fn, args, callHeaders(req));
    } catch (e) {
      const code = /^[0-9A-Z]{5}$/.test(e.code || '') ? e.code : 'P0001';
      // (like PostgREST: the hint goes along, e.g. out_of_support or too_old_to_rent_share)
      throw new HttpError(400, { code, message: e.message || String(e), details: null, hint: typeof e.hint === 'string' ? e.hint : null });
    }
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://hub.local');
    const isAuth = url.pathname.startsWith('/auth/v1/');
    const isRest = url.pathname.startsWith('/rest/v1/');
    if (!isAuth && !isRest) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('FastCompute local hub\n');
      return;
    }
    try {
      if (req.method !== 'POST') throw new HttpError(405, { message: 'use POST' });
      if (isAuth && (url.pathname === '/auth/v1/dev-login' || url.pathname === '/auth/v1/token')) {
        sendJson(res, 200, await handleAuth(req, url));
        return;
      }
      const rpc = /^\/rest\/v1\/rpc\/([A-Za-z0-9_]{1,63})$/.exec(url.pathname);
      if (rpc) {
        sendJson(res, 200, await handleRpc(req, rpc[1]));
        return;
      }
      throw new HttpError(404, { message: 'not found' });
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.status === 413) res.setHeader('connection', 'close');
        sendJson(res, e.status, e.body);
      } else {
        log(`http error: ${e.stack || e}`);
        sendJson(res, 500, { message: 'hub error' });
      }
    }
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { message: 'hub error' });
    });
  });
  const wss = new WebSocketServer({ server, maxPayload: 1 << 20 });
  wss.on('connection', (ws, req) => {
    ws.uid = null;
    ws.callHeaders = callHeaders(req);
    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        ws.close(1003, 'bad json');
        return;
      }
      const id = msg && msg.id;
      try {
        const result = await handle(ws, msg);
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id, result }));
      } catch (e) {
        const hint = typeof e.hint === 'string' ? { hint: e.hint } : {};
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id, error: e.message || String(e), ...hint }));
      }
    });
    ws.on('close', () => detach(ws));
    ws.on('error', () => {});
  });

  await db.onInbox((uid) => {
    for (const ws of sockets.get(uid) || []) {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'notify', kind: 'inbox' }));
    }
  });
  await db.onRelay((uid) => {
    for (const ws of sockets.get(uid) || []) {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'notify', kind: 'relay' }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  return {
    url: `ws://${host}:${actualPort}`,
    port: actualPort,
    db,
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const googleClientIds = args.flatMap((a, i) => (a === '--google-client-id' ? [args[i + 1]] : []));
  const dataDir = args.includes('--memory')
    ? null
    : opt('--data', path.join(process.env.LOCALAPPDATA || '.', 'FastCompute', 'hub-local', 'db'));
  startHub({
    port: Number(opt('--port', 8787)),
    host: opt('--host', '127.0.0.1'),
    dataDir,
    googleClientIds,
    log: (line) => console.log(new Date().toISOString(), line),
  }).then((hub) => {
    console.log(`FastCompute local hub listening on ${hub.url}${dataDir ? ` (data: ${dataDir})` : ' (in memory)'}`);
  }).catch((e) => {
    console.error('hub failed to start:', e);
    process.exit(1);
  });
}

module.exports = { startHub };
