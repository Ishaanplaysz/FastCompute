'use strict';
// The local test hub's database: PGlite (Postgres in WebAssembly) running the exact same
// supabase/setup.sql as Supabase, and calling functions the way Supabase's API does
// (as the "authenticated" role, with auth.uid() set to the caller).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

const SETUP_SQL = path.join(__dirname, '..', 'supabase', 'setup.sql');
const SHIM_SQL = path.join(__dirname, 'shim.sql');
const APP_VERSION = require('../package.json').version;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

class HubDb {
  constructor(db) {
    this.db = db;
    this.api = new Map(); // function name -> [{ name, type }]
    this.anonApi = new Set(); // functions callable without signing in (hub_info)
  }

  static async open(dataDir) {
    if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
    const db = await PGlite.create(dataDir ? { dataDir } : {});
    const hub = new HubDb(db);
    await db.exec(fs.readFileSync(SHIM_SQL, 'utf8'));
    await db.exec(fs.readFileSync(SETUP_SQL, 'utf8'));
    await hub.loadApi();
    return hub;
  }

  // The callable API = public functions the "authenticated" role may execute (and the few "anon" may, signed out).
  async loadApi() {
    const { rows } = await this.db.query(`
      select p.proname as name, coalesce(p.proargnames, '{}') as argnames,
             array(select format_type(t.oid, null) from unnest(p.proargtypes::oid[]) with ordinality as t(oid, n) order by n) as argtypes,
             has_function_privilege('anon', p.oid, 'execute') as anon
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'execute')`);
    this.api.clear();
    this.anonApi.clear();
    for (const r of rows) {
      this.api.set(r.name, r.argtypes.map((type, i) => ({ name: r.argnames[i], type })));
      if (r.anon) this.anonApi.add(r.name);
    }
  }

  async close() {
    await this.db.close();
  }

  // Calls an API function as user `uid` (null = signed out, only anonApi functions) with named arguments (missing ones
  // are null). `headers` are the HTTP headers the function sees, like on Supabase (x-forwarded-for, x-fastcompute-version).
  // Callers in this process (tests, seed scripts) are this version of the app, like the real apps (V0.0.1.4+) that
  // always say it, unless they set x-fastcompute-version themselves (null = an app that does not say).
  async call(uid, fn, args = {}, headers = null) {
    const params = this.api.get(fn);
    if (!params) throw new Error(`unknown function ${fn}`);
    if (!uid && !this.anonApi.has(fn)) throw new Error('not signed in');
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('bad arguments');
    const known = new Set(params.map((p) => p.name));
    for (const key of Object.keys(args)) {
      if (!known.has(key)) throw new Error(`unknown argument ${key} for ${fn}`);
    }
    const values = [];
    const parts = params.map((p) => {
      const v = args[p.name];
      values.push(v === undefined || v === null ? null : p.type === 'jsonb' ? JSON.stringify(v) : String(v));
      return `${p.name} => $${values.length}::${p.type}`;
    });
    const h = {};
    const given = headers || {};
    const all = Object.keys(given).some((k) => k.toLowerCase() === 'x-fastcompute-version') ? given : { 'x-fastcompute-version': APP_VERSION, ...given };
    for (const [k, v] of Object.entries(all)) if (v !== undefined && v !== null && v !== '') h[k.toLowerCase()] = String(v);
    return this.db.transaction(async (tx) => {
      if (uid) await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid]);
      await tx.query(`select set_config('request.headers', $1, true)`, [JSON.stringify(h)]);
      await tx.query(uid ? 'set local role authenticated' : 'set local role anon');
      const { rows } = await tx.query(`select public.${fn}(${parts.join(', ')}) as result`, values);
      return rows[0].result;
    });
  }

  // Finds or creates an auth user for a sign-in identity. Returns the user id.
  async upsertUser({ provider, sub, email = null, meta = {} }) {
    const { rows } = await this.db.query(
      `insert into auth.users (provider, provider_sub, email, raw_user_meta_data)
       values ($1, $2, $3, $4::jsonb)
       on conflict (provider, provider_sub) do update set email = excluded.email, raw_user_meta_data = excluded.raw_user_meta_data
       returning id`,
      [provider, sub, email, JSON.stringify(meta)],
    );
    return rows[0].id;
  }

  async createSession(uid) {
    const token = crypto.randomBytes(32).toString('base64url');
    await this.db.query('insert into auth.sessions (token_hash, user_id) values ($1, $2)', [sha256(token), uid]);
    return token;
  }

  async resolveSession(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const { rows } = await this.db.query('select user_id from auth.sessions where token_hash = $1', [sha256(token)]);
    return rows.length ? rows[0].user_id : null;
  }

  async deleteSession(token) {
    await this.db.query('delete from auth.sessions where token_hash = $1', [sha256(token)]);
  }

  // Runs SQL as the database owner (tests and maintenance only).
  query(sql, params) {
    return this.db.query(sql, params);
  }

  async onInbox(callback) {
    return this.db.listen('fc_inbox', callback);
  }

  // v14: a relay connection setup message for one of this user's PCs (relay_send).
  async onRelay(callback) {
    return this.db.listen('fc_relay', callback);
  }
}

module.exports = { HubDb };
