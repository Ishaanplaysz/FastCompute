'use strict';
// Client for the local test hub (hub-local/server.js).
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { APP_VERSION } = require('../version');
const { hubError } = require('./errors');

class LocalHubClient extends EventEmitter {
  constructor({ url }) {
    super();
    this.mode = 'local';
    this.url = url;
    this.ws = null;
    this.connected = false;
    this.ready = false;            // connected and session resumed (if any)
    this.token = null;
    this.userId = null;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.backoff = 500;
    this.waiters = [];
  }

  start(session) {
    this.token = session?.token || null;
    this.connect();
  }

  connect() {
    if (this.closed) return;
    const ws = new WebSocket(this.url, {
      handshakeTimeout: 10000, maxPayload: 8 << 20,
      headers: { 'x-fastcompute-version': APP_VERSION, 'x-fastcompute-platform': 'pc' },
    });
    this.ws = ws;
    ws.on('open', async () => {
      this.backoff = 500;
      this.connected = true;
      if (this.token) {
        try {
          const r = await this.send({ op: 'resume', token: this.token });
          this.userId = r.userId;
        } catch (e) {
          this.token = null;
          this.userId = null;
          this.emit('session-expired', e);
        }
      }
      this.ready = true;
      this.emit('status', true);
      for (const w of this.waiters.splice(0)) w.resolve();
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.op === 'notify') {
        this.emit('notify', msg);
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      // (the hub's hint goes along, like Supabase's: out_of_support, too_old_to_rent_share)
      if (msg.error) p.reject(Object.assign(new Error(msg.error), typeof msg.hint === 'string' ? { hint: msg.hint } : {}));
      else p.resolve(msg.result);
    });
    ws.on('close', () => {
      const wasReady = this.ready;
      this.connected = false;
      this.ready = false;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('lost connection to the hub'));
      }
      this.pending.clear();
      if (wasReady) this.emit('status', false);
      if (!this.closed) {
        setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 15000);
      }
    });
    ws.on('error', () => {});
  }

  send(msg, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('not connected to the hub'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('the hub did not answer in time'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  whenReady(timeoutMs = 15000) {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const w = { resolve, reject };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          reject(new Error(`can't reach the hub at ${this.url}`));
        }
      }, timeoutMs);
    });
  }

  session() {
    return this.token ? { token: this.token } : null;
  }

  // Account switching: keep the current sign-in, or make a kept one current again.
  async exportSession() {
    return this.session();
  }

  async importSession(blob) {
    await this.whenReady();
    if (!blob?.token) throw Object.assign(new Error('this account needs to sign in again'), { needsSignIn: true });
    let r;
    try {
      r = await this.send({ op: 'resume', token: blob.token });
    } catch (e) {
      if (/session expired/i.test(e.message)) e.needsSignIn = true; // the hub answered: that sign-in has ended
      throw e;
    }
    this.token = blob.token;
    this.userId = r.userId;
    return { userId: r.userId };
  }

  async login(params) {
    await this.whenReady();
    const r = await this.send({ op: 'login', ...params });
    this.token = r.token;
    this.userId = r.userId;
    return { userId: r.userId };
  }

  async logout() {
    try {
      if (this.ready) await this.send({ op: 'logout', token: this.token }, 5000);
    } catch {
      // signing out locally is enough
    }
    this.token = null;
    this.userId = null;
  }

  async rpc(fn, args = {}) {
    await this.whenReady();
    if (!this.userId) throw new Error('please sign in first');
    try {
      return await this.send({ op: 'rpc', fn, args });
    } catch (e) {
      throw hubError(null, e.message, e.hint);
    }
  }

  // The hub's version and the app versions it serves (works signed out).
  async info() {
    await this.whenReady();
    try {
      return await this.send({ op: 'rpc', fn: 'hub_info', args: {} });
    } catch (e) {
      throw hubError(null, e.message, e.hint);
    }
  }

  close() {
    this.closed = true;
    if (this.ws) this.ws.terminate();
  }
}

module.exports = { LocalHubClient };
