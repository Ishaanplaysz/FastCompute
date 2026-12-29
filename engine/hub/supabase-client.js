'use strict';
// Client for the real hub on Supabase. Same interface as LocalHubClient.
const { EventEmitter } = require('node:events');
const { APP_VERSION } = require('../version');
const { hubError, plainWords } = require('./errors');

// Sent with every hub request: the hub refuses apps that are too old ("out of support").
const APP_HEADERS = { 'x-fastcompute-version': APP_VERSION, 'x-fastcompute-platform': 'pc' };

// PostgREST's "the sign-in token is too old" answers (PGRST301 in older versions, PGRST303 in newer ones).
const isExpiredToken = (e) => /jwt expired/i.test(e.message || '') || ((e.code === 'PGRST301' || e.code === 'PGRST303') && /expired/i.test(e.message || ''));

// Two calls that got in each other's way (a deadlock, or a serialization failure): the database stopped this one and
// took all of it back, so it can simply be sent again.
const isCollision = (e) => e.code === '40P01' || e.code === '40001';

// A sign-in error that only means the hub can't be reached (or has a problem): the sign-in itself may still be good.
const isOffline = (e) => e.name === 'AuthRetryableFetchError' || !e.status || e.status >= 500;

// When a sign-in token runs out (milliseconds since 1970), or 0 if it can't be read.
function jwtExpiresAt(jwt) {
  try {
    return Number(JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')).exp) * 1000 || 0;
  } catch {
    return 0;
  }
}

class SupabaseHubClient extends EventEmitter {
  constructor({ url, anonKey, store, timeoutMs = 20000 }) {
    super();
    this.mode = 'supabase';
    this.url = url;
    this.anonKey = anonKey;
    this.store = store; // { get(): object, set(object) } persisted (encrypted) by the engine
    this.timeoutMs = timeoutMs; // for each request, its answer included
    this.userId = null;
    this.connected = false;
    this.ready = false;
    this.channel = null;
  }

  start() {
    const { createClient } = require('@supabase/supabase-js');
    const data = { ...(this.store.get() || {}) };
    this.storageData = data;
    const storage = {
      getItem: (k) => (k in data ? data[k] : null),
      setItem: (k, v) => {
        data[k] = v;
        this.store.set(data);
      },
      removeItem: (k) => {
        delete data[k];
        this.store.set(data);
      },
    };
    const fetchInTime = (input, init = {}) => {
      const limit = AbortSignal.timeout(this.timeoutMs);
      return fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit });
    };
    this.client = createClient(this.url, this.anonKey, {
      auth: { storage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      global: { headers: APP_HEADERS, fetch: fetchInTime },
    });
    this.client.auth.onAuthStateChange((event, session) => {
      const uid = session?.user?.id || null;
      if (uid !== this.userId) {
        this.userId = uid;
        this.subscribe();
      }
      // New tokens (signed in, or renewed about every hour): the engine keeps them for account switching.
      if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session?.refresh_token && uid) {
        this.emit('session-changed', { access_token: session.access_token, refresh_token: session.refresh_token, user_id: uid });
      }
      // Our own sign-out or account switch is not a lost session.
      if (event === 'SIGNED_OUT' && !this.quietSignOut) this.emit('session-expired', new Error('signed out'));
    });
    this.client.auth.getSession().then(({ data: s }) => {
      this.userId = s?.session?.user?.id || null;
      this.subscribe();
      this.connected = true;
      this.ready = true;
      this.emit('status', true);
    });
  }

  subscribe() {
    if (this.channel) {
      this.client.removeChannel(this.channel);
      this.channel = null;
    }
    if (!this.userId) return;
    this.channel = this.client
      .channel(`inbox-${this.userId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'inbox', filter: `user_id=eq.${this.userId}` },
        () => this.emit('notify', { kind: 'inbox' }))
      // v14: a relay connection setup message for one of my PCs (relay_send)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'relay_signals', filter: `to_owner=eq.${this.userId}` },
        () => this.emit('notify', { kind: 'relay' }))
      .subscribe();
  }

  session() {
    return null; // supabase-js keeps its own session in `store`
  }

  // The current sign-in, to keep while another account is used on this PC (account switching).
  async exportSession() {
    await this.whenReady();
    const { data } = await this.client.auth.getSession(); // waits for a token refresh that is in progress
    const s = data?.session;
    return s ? { access_token: s.access_token, refresh_token: s.refresh_token, user_id: s.user?.id || null } : null;
  }

  // Makes a kept sign-in the current one again. The previous one is not signed out (it stays valid).
  // Errors carry needsSignIn when the kept sign-in itself is no good (not when the hub just can't be reached).
  async importSession(blob) {
    await this.whenReady();
    if (!blob?.access_token || !blob?.refresh_token) throw Object.assign(new Error('this account needs to sign in again'), { needsSignIn: true });
    this.quietSignOut = true;
    try {
      const { data, error } = await this.client.auth.setSession({ access_token: blob.access_token, refresh_token: blob.refresh_token });
      if (error || !data?.session) {
        const offline = !!error && isOffline(error);
        throw Object.assign(new Error(plainWords(error?.message) || 'this account needs to sign in again'), { needsSignIn: !offline });
      }
      this.userId = data.session.user.id;
      this.subscribe();
      return { userId: this.userId };
    } finally {
      this.quietSignOut = false;
    }
  }

  // Ends a kept sign-in that is not the current one (an account removed from this PC). Best effort.
  async revokeSession(blob) {
    if (!blob?.refresh_token) return;
    const post = (pathAndQuery, body, token) => fetch(`${this.url}/auth/v1/${pathAndQuery}`, {
      method: 'POST',
      headers: { apikey: this.anonKey, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(8000),
    });
    try {
      let token = blob.access_token;
      if (!token || jwtExpiresAt(token) < Date.now() + 30000) {
        const r = await post('token?grant_type=refresh_token', { refresh_token: blob.refresh_token });
        if (!r.ok) return; // already ended
        token = (await r.json()).access_token;
      }
      if (token) await post('logout?scope=local', null, token);
    } catch {
      // the hub can't be reached: the sign-in is still deleted from this PC
    }
  }

  async whenReady(timeoutMs = 15000) {
    const start = Date.now();
    while (!this.ready) {
      if (Date.now() - start > timeoutMs) throw new Error("can't reach the hub");
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async login({ mode, idToken, nonce }) {
    if (mode !== 'google') throw new Error('this hub only supports Google sign-in');
    await this.whenReady();
    const { data, error } = await this.client.auth.signInWithIdToken({ provider: 'google', token: idToken, nonce });
    if (error) throw new Error(plainWords(error.message));
    this.userId = data.user.id;
    this.subscribe();
    return { userId: this.userId };
  }

  // Signs out on this PC only. supabase-js' default scope is 'global', which would also sign the account out
  // on the phone and every other PC. If the hub can't be reached, the session is still forgotten here.
  async logout() {
    this.quietSignOut = true;
    try {
      const { error } = await this.client.auth.signOut({ scope: 'local' });
      if (error) this.forgetStoredSession();
    } catch {
      this.forgetStoredSession();
    } finally {
      this.quietSignOut = false;
    }
    this.userId = null;
    this.subscribe();
  }

  forgetStoredSession() {
    for (const k of Object.keys(this.storageData || {})) delete this.storageData[k];
    this.store.set({});
  }

  async rpc(fn, args = {}) {
    await this.whenReady();
    if (!this.userId) throw new Error('please sign in first');
    // Renews a sign-in that is about to run out. If the hub can't be reached for that, the call ends here:
    // supabase-js would still send it, but as if nobody were signed in.
    const { error: signInError } = await this.client.auth.getSession();
    if (signInError && isOffline(signInError)) throw hubError(null, signInError.message);
    let { data, error } = await this.client.rpc(fn, args);
    // The hub says the sign-in token is too old (supabase-js renews it by this PC's clock, which may run slow):
    // renew it now and try once more.
    if (error && isExpiredToken(error)) {
      const { error: renewError } = await this.client.auth.refreshSession();
      if (!renewError) ({ data, error } = await this.client.rpc(fn, args));
      else if (isOffline(renewError)) error = renewError;
    }
    for (let more = 2; error && isCollision(error) && more > 0; more--) {
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 250)); // (not both at the same moment again)
      ({ data, error } = await this.client.rpc(fn, args));
    }
    if (error) throw hubError(error.code, error.message, error.hint);
    return data;
  }

  // The hub's version and the app versions it serves (works signed out).
  async info() {
    await this.whenReady();
    const { data, error } = await this.client.rpc('hub_info');
    if (error) throw hubError(error.code, error.message, error.hint);
    return data;
  }

  close() {
    if (this.channel) this.client.removeChannel(this.channel);
  }
}

module.exports = { SupabaseHubClient };
