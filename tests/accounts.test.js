'use strict';
// Account switching on one PC: the engine with the local test hub, and the Supabase client's sign-out rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { SupabaseHubClient } = require('../engine/hub/supabase-client');
const { hubError } = require('../engine/hub/errors');
const { termsVersion: TERMS_VERSION, rulesVersion: RULES } = require('../engine/legal').load();
const AGREE = { version: TERMS_VERSION, ageGroup: 'adult' }; // the test person agrees to the Terms

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// A new host comes online, and the engine's account rents a mini-PC there. Returns the rental's id.
async function rentPc(e, hub) {
  const host = await hub.db.upsertUser({ provider: 'dev', sub: 'host', email: 'host@local.test', meta: { full_name: 'host' } });
  await hub.db.call(host, 'ensure_profile');
  await hub.db.call(host, 'accept_terms', { p_version: TERMS_VERSION, p_age_group: 'adult' });
  const hostDev = await hub.db.call(host, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: 'h', p_info: { accel: 'tcg' } });
  await hub.db.call(host, 'device_sync', { p_device: hostDev.id });
  const offer = await hub.db.call(host, 'upsert_offer', {
    p_device: hostDev.id, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_prices: { cpu_core_h: 1_000_000 }, p_internet: true,
    p_agreed_host: '1',
  });
  const { rentalId } = await e.call('rent.minipc', { agreeRules: RULES, offerId: offer.id, cores: 1, ramGb: 1, diskGb: 2 });
  await e.freshSync();
  return rentalId;
}

test('switching accounts on one PC (local hub)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-accounts-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = async () => {
    const e = new Engine({
      profileName: 'pc',
      config: { root, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true },
      bridge: createStandaloneBridge({}),
    });
    engines.push(e);
    await e.start();
    return e;
  };
  t.after(async () => {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  let e = await mk();
  const list = () => e.state().accounts.map((a) => `${a.name}${a.current ? '*' : ''}`);
  const kept = (id) => e.accountList().find((a) => a.id === id);

  await e.signInDev('alice', AGREE);
  const alice = e.user.id;
  assert.deepEqual(list(), ['alice*']);
  assert.deepEqual(Object.keys(e.state().accounts[0]).sort(), ['avatar', 'current', 'email', 'id', 'name', 'stopsRentals', 'switching']);
  assert.ok(!('session' in e.state().accounts[0]), 'the UI never sees a sign-in token');

  // Sharing belongs to this PC: it stops when another account is added.
  e.profile.updateSettings({ sharing: { minipc: { enabled: true } } });
  // What alice rents from this PC stops too (the person's choice); she sees how many before switching.
  const rentalId = await rentPc(e, hub);
  assert.equal(e.state().accounts[0].stopsRentals, 1);
  await e.signInDev('bob', AGREE);
  const bob = e.user.id;
  assert.notEqual(bob, alice);
  assert.deepEqual(list(), ['bob*', 'alice']);
  assert.equal(e.state().user.credits, 0, 'the free 200 credits come once per PC: alice got them');
  assert.deepEqual(e.state().user.gift, { given: false, note: 'pc_used' });
  assert.equal(e.profile.settings.sharing.minipc.enabled, false, 'switching stops sharing on this PC');
  const { rows } = await hub.db.query('select state from rentals where id = $1', [rentalId]);
  assert.equal(rows[0].state, 'ended', "switching stopped alice's rental on this PC");

  // Switch back without signing in again; a double click is harmless.
  await Promise.all([e.switchAccount({ id: alice }), e.switchAccount({ id: alice })]);
  assert.equal(e.user.id, alice);
  assert.equal(e.state().user.name, 'alice');
  assert.deepEqual(list(), ['alice*', 'bob']);
  assert.ok(e.identity?.deviceId, 'the PC is registered for alice again');

  await assert.rejects(e.forgetAccount({ id: alice }), /using now/);
  await assert.rejects(e.switchAccount({ id: 'nobody' }), /not on this PC/);

  // Offline: the kept account stays (it was not its sign-in that failed).
  const realImport = e.hub.importSession.bind(e.hub);
  const bobToken = kept(bob).session.token;
  e.hub.importSession = async (blob) => {
    if (blob?.token === bobToken) throw new Error('lost connection to the hub');
    return realImport(blob);
  };
  await assert.rejects(e.switchAccount({ id: bob }), /Could not switch accounts right now/);
  e.hub.importSession = realImport;
  assert.equal(e.user?.id, alice, 'back on alice');
  assert.deepEqual(list(), ['alice*', 'bob']);

  // A kept sign-in that ended at the hub: that account is removed and the PC goes back to the one before.
  await hub.db.deleteSession(bobToken);
  await assert.rejects(e.switchAccount({ id: bob }), /bob has to sign in with Google again/);
  assert.equal(e.user?.id, alice);
  assert.deepEqual(list(), ['alice*']);

  // Remove a kept account.
  await e.signInDev('carol', AGREE);
  const carol = e.user.id;
  await e.switchAccount({ id: alice });
  await e.forgetAccount({ id: carol });
  assert.deepEqual(list(), ['alice*']);

  // Sign out: only this account leaves; "Continue as" the others stays possible.
  await e.signInDev('bob', AGREE);
  await e.signOut();
  assert.equal(e.state().user, null);
  assert.deepEqual(list(), ['alice']);
  await e.switchAccount({ id: alice });
  assert.equal(e.user.id, alice);

  // The current account is used again after a restart.
  await e.stop();
  e = await mk();
  await waitFor(() => e.user, 15000, 'the kept sign-in after a restart');
  assert.equal(e.user.id, alice);
  assert.deepEqual(list(), ['alice*']);
});

test('"Delete my account": the hub goes first, and only after its OK this PC forgets that account', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-delete-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const e = new Engine({
    profileName: 'pc',
    config: { root, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true },
    bridge: createStandaloneBridge({}),
  });
  t.after(async () => {
    await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  const keyFolder = e.profile.folder('keys'); // ("Connect apps" kept an open key here, until V0.0.2.1)
  await e.start();
  assert.equal(fs.existsSync(keyFolder), false, 'the old open key is gone');
  await assert.rejects(e.call('account.delete'), /^Error: Please sign in first\.$/);

  await e.signInDev('alice', AGREE);
  const alice = e.user.id;
  await e.signInDev('bob', AGREE);
  const bob = e.user.id;
  await e.switchAccount({ id: alice });
  const rentalId = await rentPc(e, hub);
  e.renterRole.setOs(rentalId, 'alpine');
  e.profile.updateSettings({ sharing: { gpu: { enabled: true }, minipc: { cardForAll: true } } });
  e.renterRole.storage.save();
  e.cart.data();
  e.cart.save();
  e.profile.writeSecret('rental-old', {});
  const secret = (name) => fs.existsSync(e.profile.path('secrets', `${name}.bin`));
  const filesOf = (id) => [...fs.readdirSync(e.profile.dir), ...fs.readdirSync(e.profile.path('secrets'))].filter((n) => n.includes(id)).sort();
  const alices = filesOf(alice);
  const bobs = filesOf(bob);
  for (const name of [`cart-${alice}.json`, `identity-${alice}.bin`, `storage-${alice}.bin`]) assert.ok(alices.includes(name), name);

  // What this PC keeps for people who rent from alice: a running PC, and a backup for another host's PC.
  let destroyed = 0;
  const backup = e.hostRole.backupFile('someones-backup');
  const lendOut = () => {
    e.hostRole.hosting = [{ rental_id: 'someones-backup', kind: 'minipc', role: 'standby', state: 'active' }];
    e.hostRole.vms.set('someones-pc', { id: 'someones-pc', vm: { destroy: async () => { destroyed += 1; } } });
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, 'x');
  };

  const rpc = e.hub.rpc.bind(e.hub);
  const no = "The owner's account can't be deleted in the app.";
  e.hostRole.onSync = () => {}; // (a normal sync would clean up these made-up rentals)
  for (const [answer, sentence] of [
    [hubError('P0001', no), no],
    [hubError('PGRST202', 'Could not find the function public.delete_my_account without parameters in the schema cache'),
      'This works after the next online update. Nothing was deleted.'],
    [new Error('lost connection to the hub'), 'FastCompute is not online right now. Nothing was deleted on this PC. Try again in a minute.'],
  ]) {
    e.hub.rpc = async (fn, args) => {
      if (fn === 'delete_my_account') throw answer;
      return rpc(fn, args);
    };
    lendOut();
    await assert.rejects(e.call('account.delete'), { message: sentence });
    assert.equal(e.user?.id, alice, 'still signed in');
    assert.deepEqual([filesOf(alice), secret(`rental-${rentalId}`)], [alices, true], 'nothing was deleted');
    assert.deepEqual([destroyed, fs.existsSync(backup), e.profile.settings.sharing.gpu.enabled], [0, true, true], 'nothing was stopped');
    assert.equal(e.hubOld, false, 'the rest of the app goes on as before');
    e.hostRole.vms.delete('someones-pc');
  }
  e.hub.rpc = rpc;
  await e.freshSync();
  assert.ok(e.sync.renting.some((r) => r.rental_id === rentalId), 'the rented PC is still there');

  lendOut();
  assert.deepEqual(await e.call('account.delete'), { ok: true });
  const { rows } = await hub.db.query(`select (select count(*)::int from profiles where id = $1) as people,
    (select count(*)::int from rentals where state in ('requested', 'starting', 'active', 'failover')) as rentals`, [alice]);
  assert.deepEqual(rows[0], { people: 0, rentals: 0 }, 'gone at the hub too');
  assert.deepEqual([e.user, e.hub.userId, e.profile.readSecret('session')], [null, null, null], 'signed out');
  assert.deepEqual([filesOf(alice), secret(`rental-${rentalId}`)], [[], false], 'nothing of this account is left on this PC');
  assert.deepEqual([destroyed, fs.existsSync(backup), e.profile.settings.sharing.gpu.enabled], [1, false, false], 'its shares stopped');
  assert.equal(e.profile.settings.sharing.minipc.cardForAll, false, 'the next account chooses again who may use the graphics card');
  assert.deepEqual(e.state().accounts.map((a) => a.id), [bob], 'the other account stays');
  assert.deepEqual([filesOf(bob), secret('rental-old')], [bobs, true]);
  e.cart.save();
  assert.deepEqual(filesOf(alice), [], 'and nothing writes it again');

  await e.switchAccount({ id: bob });
  await e.call('account.delete');
  assert.deepEqual([e.state().accounts, filesOf(bob), secret('rental-old')], [[], [], false], 'the last account takes older leftovers along');
});

test('Supabase sign-out only signs out this PC, and kept sign-ins that ended are told apart from being offline', async () => {
  const saved = [];
  const c = new SupabaseHubClient({ url: 'https://example.invalid', anonKey: 'anon', store: { get: () => ({}), set: (v) => saved.push(v) } });
  c.ready = true;
  c.subscribe = () => {};
  c.storageData = { 'sb-auth-token': 'x' };
  const calls = [];
  let answer = { error: null };
  c.client = {
    auth: {
      signOut: async (o) => {
        calls.push(o);
        return answer;
      },
      setSession: async () => answer,
    },
  };

  await c.logout();
  assert.deepEqual(calls, [{ scope: 'local' }], 'never scope global: that would sign the phone out too');
  assert.equal(saved.length, 0);

  answer = { error: { name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' } };
  await c.logout();
  assert.deepEqual(saved.at(-1), {}, 'offline sign-out still forgets the sign-in on this PC');
  assert.deepEqual(c.storageData, {});

  const blob = { access_token: 'a', refresh_token: 'r' };
  await assert.rejects(c.importSession(blob), (e) => e.needsSignIn === false);
  answer = { error: { name: 'AuthApiError', status: 400, message: 'Invalid Refresh Token: Already Used' } };
  await assert.rejects(c.importSession(blob), (e) => e.needsSignIn === true);
  await assert.rejects(c.importSession(null), (e) => e.needsSignIn === true);
});

test('a switch clicked while the PC signs in by itself never mixes two accounts, and "Continue as" uses the live sign-in', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-accounts-race-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = async () => {
    const e = new Engine({
      profileName: 'pc',
      config: { root, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true },
      bridge: createStandaloneBridge({}),
    });
    engines.push(e);
    await e.start();
    return e;
  };
  // Slows the hub down (or makes it fail once) for one engine.
  const meddle = (e, fn) => {
    const rpc = e.hub.rpc.bind(e.hub);
    e.hub.rpc = async (name, args) => {
      await fn(name);
      return rpc(name, args);
    };
  };
  t.after(async () => {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  let e = await mk();
  await e.signInDev('alice', AGREE);
  const alice = e.user.id;
  await e.signInDev('bob', AGREE);
  const bob = e.user.id;
  await e.stop();

  // At start the PC carries on as bob by itself (slowly); alice is picked in the middle of it.
  e = await mk();
  meddle(e, (name) => (name === 'ensure_profile' || name === 'register_device' ? sleep(200) : null));
  await new Promise((resolve, reject) => {
    e.hub.once('status', () => e.switchAccount({ id: alice }).then(resolve, reject));
  });
  await waitFor(() => !e.accountBusy, 10000, 'account changes to finish');
  assert.equal(e.user.id, alice);
  assert.equal(e.hub.userId, alice, 'the hub client holds the same account as the app');
  assert.equal(e.state().user.name, 'alice');
  await e.switchAccount({ id: bob });
  assert.equal(e.state().user.name, 'bob', "bob's kept sign-in is still bob's");

  // The automatic start fails (offline) while the hub client is signed in as bob, and his kept copy is old:
  // "Continue as bob" uses the live sign-in instead of the old copy (which would drop bob from this PC).
  await e.stop();
  e = await mk();
  let offline = true;
  meddle(e, (name) => {
    if (name === 'ensure_profile' && offline) {
      offline = false;
      throw new Error('lost connection to the hub');
    }
  });
  await waitFor(() => e.hub.userId === bob && !offline && !e.accountBusy, 15000, 'the automatic sign-in to fail');
  assert.equal(e.user, null);
  e.saveAccounts(e.accountList().map((a) => (a.id === bob ? { ...a, session: { token: 'an-old-token' } } : a)));
  await e.switchAccount({ id: bob });
  assert.equal(e.user.id, bob);
  assert.deepEqual(e.state().accounts.map((a) => a.id).sort(), [alice, bob].sort(), 'bob is still on this PC');
  assert.notEqual(e.accountList().find((a) => a.id === bob).session.token, 'an-old-token', 'the live sign-in was kept');

  // Renewed tokens are kept for accounts on this PC only.
  e.keepSession({ access_token: 'a', refresh_token: 'r', user_id: 'someone-else' });
  assert.ok(!e.accountList().some((a) => a.id === 'someone-else'));
  e.keepSession({ access_token: 'a2', refresh_token: 'r2', user_id: alice });
  assert.equal(e.accountList().find((a) => a.id === alice).session.refresh_token, 'r2');

  // Started offline: the automatic sign-in failed. When the hub client gets its sign-in back later (Supabase renews
  // it in the background), the PC carries on with that account right away (no waiting for the 1-minute retry).
  await e.stop();
  e = await mk();
  let down = true;
  meddle(e, (name) => {
    if (name === 'ensure_profile' && down) throw new Error('lost connection to the hub');
  });
  await waitFor(() => e.hub.userId === bob && !e.accountBusy && e.autoSignInTimer, 15000, 'the automatic sign-in to fail');
  assert.equal(e.user, null);
  down = false;
  e.hub.emit('session-changed', { access_token: 'x', refresh_token: 'y', user_id: bob });
  await waitFor(() => e.user, 5000, 'the account to start when the sign-in comes back');
  assert.equal(e.user.id, bob);
});

test('Supabase passes renewed sign-in tokens on (they replace the old ones, which stop working)', () => {
  const id = require.resolve('@supabase/supabase-js');
  const real = require.cache[id];
  let onChange = null;
  const fake = {
    auth: {
      onAuthStateChange: (cb) => {
        onChange = cb;
        return { data: { subscription: { unsubscribe() {} } } };
      },
      getSession: () => new Promise(() => {}),
    },
    channel() {
      return { on() { return this; }, subscribe() { return this; } };
    },
    removeChannel() {},
  };
  require.cache[id] = { id, filename: id, loaded: true, exports: { createClient: () => fake } };
  try {
    const c = new SupabaseHubClient({ url: 'https://example.invalid', anonKey: 'anon', store: { get: () => ({}), set: () => {} } });
    const got = [];
    c.on('session-changed', (s) => got.push(s));
    c.on('session-expired', () => {});
    c.start();
    onChange('TOKEN_REFRESHED', { access_token: 'a2', refresh_token: 'r2', user: { id: 'u1' } });
    onChange('SIGNED_OUT', null);
    assert.deepEqual(got, [{ access_token: 'a2', refresh_token: 'r2', user_id: 'u1' }]);
  } finally {
    if (real) require.cache[id] = real;
    else delete require.cache[id];
  }
});

test('Terms before signing in, and the rules promise before every new PC (engine + local hub)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-terms-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const e = new Engine({
    profileName: 'pc',
    config: { root, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true },
    bridge: createStandaloneBridge({}),
  });
  t.after(async () => {
    await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  await e.start();

  const texts = await e.call('legal.get');
  assert.equal(texts.termsVersion, TERMS_VERSION);
  assert.equal(texts.rulesVersion, RULES);
  assert.ok(texts.hostVersion && /Before you share/i.test(texts.hostTitle));
  assert.match(texts.termsText, /Privacy Notice/);
  assert.match(texts.rulesText, /crypto-mining/);
  assert.equal(e.state().legal.termsNeeded, false, 'nobody signed in');
  assert.equal(e.state().app.version, require('../package.json').version);

  const refuse = /Please read and agree to the Terms first/;
  await assert.rejects(e.call('auth.signInDev', { name: 'tina' }), refuse);
  await assert.rejects(e.call('auth.signInDev', { name: 'tina', acceptTerms: { version: '0.0.1', ageGroup: 'adult' } }), refuse);
  await assert.rejects(e.call('auth.signInDev', { name: 'tina', acceptTerms: { version: TERMS_VERSION, ageGroup: 'kid' } }), refuse);
  await assert.rejects(e.call('auth.signInGoogle', {}), refuse);
  assert.equal(e.user, null, 'not signed in');
  await e.call('auth.signInDev', { name: 'tina', acceptTerms: { version: TERMS_VERSION, ageGroup: 'minor_with_parent' } });
  assert.equal(e.state().legal.termsNeeded, false);
  const { rows: agreed } = await hub.db.query(`select kind, version, age_group, client from consents where user_id = $1`, [e.user.id]);
  assert.deepEqual(agreed.map((c) => [c.kind, c.version, c.age_group, c.client]), [['terms', TERMS_VERSION, 'minor_with_parent', 'pc']]);

  // An account that never agreed (from before this version): the app must ask; its shares wait until then.
  await hub.db.query('update profiles set terms_version = null where id = $1', [e.user.id]);
  await e.freshSync();
  assert.equal(e.state().legal.termsNeeded, true);
  await assert.rejects(e.call('legal.acceptTerms', { version: TERMS_VERSION }), refuse);
  await e.call('legal.acceptTerms', { version: TERMS_VERSION, ageGroup: 'adult' });
  assert.equal(e.state().legal.termsNeeded, false);

  // The rules promise: needed for every mini-PC and storage rental, checked before anything is rented.
  const rules = /Please agree to the FastCompute rules first/;
  await assert.rejects(e.call('rent.minipc', { cores: 1, ramGb: 1, diskGb: 1 }), rules);
  await assert.rejects(e.call('rent.minipc', { cores: 1, ramGb: 1, diskGb: 1, agreeRules: '0' }), rules);
  await assert.rejects(e.call('rent.storage', { gb: 1 }), rules);
  await assert.rejects(e.call('rent.minipc', { cores: 1, ramGb: 1, diskGb: 1, agreeRules: RULES }), /No host has that much free/,
    'with the promise it goes on to look for a host');

  // The host promise: turning sharing on needs it every time; turning it off never does.
  const host = /Please agree to the host rules first/;
  await assert.rejects(e.call('sharing.update', { kind: 'gpu', enabled: true }), host);
  await assert.rejects(e.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: '0' }), host);
  assert.equal(e.profile.settings.sharing.gpu.enabled, false, 'nothing turned on without the promise');
  await e.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: texts.hostVersion });
  assert.equal(e.profile.settings.sharing.gpu.enabled, true);
  // (no GPU in tests, so nothing is published yet: the promise goes to the hub with the next share that is)
  assert.deepEqual(e.pendingHost, { id: '*', version: texts.hostVersion });
  await e.call('sharing.update', { kind: 'gpu', enabled: false });
  assert.equal(e.profile.settings.sharing.gpu.enabled, false);

  // Help: a problem report gets a ticket number from the hub.
  const ticket = await e.call('support.reportProblem', { text: 'My PC did not start', includeLogs: false });
  assert.match(ticket.ticket, /^FC-\d{6}$/);
  assert.equal((await e.call('support.help')).email, 'Support.FastCompute@gmail.com');
});