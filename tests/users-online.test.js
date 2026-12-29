'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { HubDb } = require('../hub-local/db');
const { Engine } = require('../engine/engine');

test('device_sync counts each eligible account once, not PCs or offers, without naming other users', async (t) => {
  const db = await HubDb.open();
  t.after(() => db.close());
  async function account(sub) {
    const id = await db.upsertUser({ provider: 'dev', sub, email: `${sub}@local.test` });
    await db.call(id, 'ensure_profile');
    return id;
  }
  const pc = (id) => db.call(id, 'register_device', { p_pubkey: randomBytes(32).toString('base64') });
  const me = await account('browsing');
  const host = await account('sharing');
  await assert.rejects(db.call(null, 'device_sync'), /not signed in/);
  assert.equal((await db.call(me, 'device_sync')).users_online, 0, 'no PCs have checked in');
  const mine = await pc(me);
  await pc(me);
  const sync = () => db.call(me, 'device_sync', { p_device: mine.id });
  assert.equal((await sync()).users_online, 1, 'two PCs, no offers');

  const other = await pc(host);
  await db.call(host, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  for (const [kind, cap] of [['storage', { gb: 10 }], ['minipc', { cores: 2, ram_gb: 4, disk_gb: 20 }]]) {
    await db.call(host, 'upsert_offer', { p_device: other.id, p_kind: kind, p_active: true, p_cap: cap, p_prices: {}, p_agreed_host: '1' });
  }
  const result = await sync();
  assert.equal(result.users_online, 2);
  for (const value of [host, other.id, 'sharing@local.test']) assert.ok(!JSON.stringify(result).includes(value));
  const e = engine((fn, args) => db.call(me, fn, args));
  e.identity.deviceId = mine.id;
  await e.syncOnce();
  assert.equal(e.pushed, 2);
  e.setUsersOnline(null);

  await db.query("update devices set last_seen = now() - interval '90 seconds' where id = $1", [other.id]);
  assert.equal((await sync()).users_online, 1);
  await db.query(`update devices set last_seen = now(), info = '{"app":"0"}' where id = $1`, [other.id]);
  assert.equal((await sync()).users_online, 1, 'an ineligible app version is not active');
  const resumed = await db.call(host, 'device_sync', { p_device: other.id });
  assert.equal(resumed.users_online, 2, 'the heartbeat itself counts');
  await db.query("update profiles set ban_until = now() + interval '1 hour' where id = $1", [host]);
  assert.equal((await sync()).users_online, 1);
  await db.query("update profiles set ban_until = now() - interval '1 hour' where id = $1", [host]);
  assert.equal((await sync()).users_online, 2);
  await db.query('update profiles set banned_at = now() where id = $1', [host]);
  assert.equal((await sync()).users_online, 1);
});

// Run the real sync and state paths without opening a profile or starting any services.
function engine(rpc) {
  return Object.assign(Object.create(Engine.prototype), {
    user: { id: 'me' }, identity: { deviceId: 'pc' }, hub: { ready: true, rpc }, profile: {},
    hostRole: { onSync() {}, summary: () => ({}), hostingState: () => [] },
    renterRole: { onSync() {}, rentalsState: () => [], storageState: () => ({}) },
    relay: { onSync() {} }, cart: { state: () => ({}), waitingRentals: () => [] },
    deviceInfo: () => ({}), finishNotices() {}, legalState: () => ({}), log() {}, gpuPcRules: {},
    emitState() { this.pushed = this.state().hub.usersOnline; },
  });
}

test('the PC shows a real zero, but not missing, malformed, disconnected or failed counts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const e = engine(async () => ({ users_online: 0 }));
  await e.syncOnce();
  assert.equal(e.pushed, 0);
  e.hub.ready = false;
  assert.equal(e.state().hub.usersOnline, null);
  e.hub.ready = true;
  e.hubOld = true;
  assert.equal(e.state().hub.usersOnline, null);
  e.hubOld = false;
  for (const reply of [{}, { users_online: '3' }, { users_online: -1 }, { users_online: 2.5 }]) {
    e.hub.rpc = async () => reply;
    await e.syncOnce();
    assert.equal(e.pushed, null);
  }
  e.hub.rpc = async () => ({ users_online: 9 });
  await e.syncOnce();
  assert.equal(e.pushed, 9);
  e.hub.rpc = async () => { throw new Error('offline'); };
  await e.syncOnce();
  assert.equal(e.pushed, null);
});

test('"Join our Discord": a hub without an invite gives the one in the app, a newer invite counts, any other link gives none', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const OURS = 'https://discord.gg/ApKMYvJSjB';
  const e = engine(async () => ({}));
  const from = async (link) => {
    e.hub.rpc = async () => ({ discord_invite: link });
    await e.syncOnce();
    return e.state().discordInvite;
  };
  assert.equal(e.state().discordInvite, OURS, 'before the first answer');
  for (const none of [undefined, null, '']) assert.equal(await from(none), OURS);
  for (const link of ['https://discord.gg/new-1', 'https://discord.com/invite/new-1']) assert.equal(await from(link), link);
  for (const link of ['http://discord.gg/abc', 'https://discord.gg.example.com/abc', 'https://discord.com/channels/1', 'https://discord.gg/a?b=1', 5]) {
    assert.equal(await from(link), null, String(link));
  }
  await from(undefined);
  e.hubInfo = { discord_invite: 'https://discord.gg/from-info' };
  assert.equal(e.state().discordInvite, 'https://discord.gg/from-info');
});

test('a stalled sync expires the count and its late answer cannot bring it back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const e = engine(async () => ({ users_online: 4 }));
  await e.syncOnce();
  assert.equal(e.pushed, 4);
  const delayed = Promise.withResolvers();
  e.hub.rpc = () => delayed.promise;
  const pending = e.syncOnce();
  t.mock.timers.tick(46000);
  assert.equal(e.pushed, null);
  delayed.resolve({ users_online: 5 });
  await pending;
  assert.equal(e.pushed, null);
});
