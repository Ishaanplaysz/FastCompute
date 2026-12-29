'use strict';
// The app side of mods (engine/mods.js): what an account may do, one click = one action also on a bad line, friendly
// sentences, no email address for the window, and a share of this PC that a moderator stopped.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../engine/engine');
const { Mods, RIGHTS, roleOf } = require('../engine/mods');
const { hubError } = require('../engine/hub/errors');
const { deepMerge } = require('../engine/profile');
const legal = require('../engine/legal');

const [ANNA, BEN] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const RENTAL = '33333333-3333-4333-8333-333333333333';
const LOST = 'No answer yet. Press the button again: it never counts twice.';

// answers: what the hub says to each call, in order (an Error is thrown); the last one stays.
function makeMods(...answers) {
  const calls = [];
  const engine = {
    user: { id: BEN }, identity: { deviceId: 'pc' },
    hub: {
      rpc: async (fn, args) => {
        calls.push({ fn, args });
        const a = answers.length > 1 ? answers.shift() : answers[0];
        if (a instanceof Error) throw a;
        return typeof a === 'function' ? a() : a;
      },
    },
  };
  const mods = new Mods(engine);
  mods.waitMs = 1;
  return { mods, calls, engine, ids: () => calls.map((c) => c.args.p_request) };
}
const ban = { action: 'ban', userId: ANNA, reason: 'Spam' };
const lost = () => hubError(null, 'fetch failed');

test('the profile says who is the owner or a mod', () => {
  assert.deepEqual(roleOf(['owner']), { role: 'owner', rights: RIGHTS });
  assert.deepEqual(roleOf(['stop_rental', 'ban', 'fly']), { role: 'mod', rights: ['ban', 'stop_rental'] });
  for (const none of [null, undefined, [], ['fly'], 'owner', { owner: true }]) assert.deepEqual(roleOf(none), { role: null, rights: [] });
});

test('one click is one request ID: also when the answer gets lost, and when the button is pressed again', async () => {
  const { mods, calls, ids } = makeMods(lost(), lost(), { ok: true, repeated: true }, { ok: true, repeated: false });
  assert.deepEqual(await mods.act(ban), { ok: true, repeated: true });
  assert.equal(calls.length, 3);
  assert.equal(new Set(ids()).size, 1, 'asked again with the same ID');
  assert.deepEqual(calls[0], { fn: 'mod_act', args: { p_action: 'ban', p_user: ANNA, p_reason: 'Spam', p_request: ids()[0] } });
  assert.deepEqual(await mods.act(ban), { ok: true, repeated: false });
  assert.notEqual(ids()[3], ids()[0], 'after an answer, the next click is a new one');

  const bad = makeMods(lost(), lost(), lost(), hubError('57014', 'canceling statement due to statement timeout'), { ok: true });
  await assert.rejects(bad.mods.act(ban), (e) => e.message === LOST);
  await bad.mods.act(ban);
  assert.deepEqual([bad.calls.length, new Set(bad.ids()).size], [5, 1], 'pressed again after no answer: still the same click');

  const no = makeMods(hubError('P0001', 'Write why.'), { ok: true });
  await assert.rejects(no.mods.act(ban), /^Error: Write why\.$/);
  await no.mods.act(ban);
  assert.deepEqual([no.calls.length, new Set(no.ids()).size], [2, 2], 'a refusal is an answer');

  const local = makeMods(hubError(null, 'Write why.'), hubError(null, 'lost connection to the hub'), { ok: true });
  local.engine.hub.mode = 'local';
  await assert.rejects(local.mods.act(ban), /^Error: Write why\.$/, 'the local test hub refuses without a code');
  await local.mods.act(ban);
  assert.deepEqual([local.calls.length, new Set(local.ids()).size], [3, 2]);
});

test('a double click asks the hub once', async () => {
  let answer;
  const { mods, calls } = makeMods(() => new Promise((r) => { answer = r; }));
  const both = [mods.act(ban), mods.act(ban)];
  await new Promise(setImmediate);
  answer({ ok: true, repeated: false });
  assert.deepEqual(await Promise.all(both), [{ ok: true, repeated: false }, { ok: true, repeated: false }]);
  assert.equal(calls.length, 1);
});

test('credits go out as microcredits, and only whole ones; a stop names what to stop', async () => {
  const { mods, calls } = makeMods({ ok: true });
  await mods.act({ action: 'add_credits', userId: ANNA, credits: 250, reason: 'Sorry' });
  await mods.act({ action: 'stop_rental', userId: ANNA, rentalId: RENTAL });
  await mods.setRights({ userId: ANNA, rights: ['stop_share', 'ban'] });
  assert.equal(calls[0].args.p_amount_micro, 250_000_000);
  assert.equal(calls[1].args.p_resource, RENTAL);
  assert.deepEqual([calls[2].fn, calls[2].args.p_rights], ['mod_set_rights', ['ban', 'stop_share']]);
  for (const credits of [0, -5, 1.5, 1_000_001, NaN, '5', undefined]) {
    await assert.rejects(mods.act({ action: 'remove_credits', userId: ANNA, credits }), /whole credits/, String(credits));
  }
  await assert.rejects(mods.act({ action: 'stop_share', userId: ANNA }), /Pick the share to stop/);
  await assert.rejects(mods.act({ action: 'ban', userId: 'anna@example.com' }), /Pick a person first/);
  await assert.rejects(mods.setRights({ userId: ANNA, rights: ['owner'] }), /bad rights/);
  assert.equal(calls.length, 3, 'nothing else went out');
});

test('an older hub, a missing right and somebody else\'s ban are one plain sentence each', async () => {
  const say = async (error) => {
    const { mods, calls } = makeMods(error);
    const e = await mods.act(ban).then(() => assert.fail('it must fail'), (x) => x);
    assert.equal(calls.length, 1);
    return [e.message, e.hubOld, e.blocked];
  };
  assert.deepEqual(await say(hubError('PGRST202', 'Could not find the function public.mod_act in the schema cache')),
    ['Mod tools start to work after the next online update.', undefined, undefined], 'the rest of the app must not say "Updating"');
  assert.deepEqual(await say(hubError('42501', 'permission denied for function mod_act')), ['You are not allowed to do this.', undefined, undefined]);
  assert.deepEqual(await say(hubError('P0001', 'This person is already banned from FastCompute.')),
    ['This person is already banned from FastCompute.', undefined, undefined], 'not my ban: no ban screen here');
  assert.equal((await say(hubError('P0001', 'This Google account is banned from FastCompute (Spam).')))[2], 'account');
});

test('the window gets no email address and only pictures from Google', async (t) => {
  const opened = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    opened.push(url);
    return new Response(Buffer.from('x'), { headers: { 'content-type': 'image/png' } });
  });
  const google = 'https://lh3.googleusercontent.com/a/anna=s96-c';
  const { mods, calls } = makeMods({
    users: [
      { id: ANNA, name: 'Anna', email: 'anna@example.com', avatar: google, role: 'mod', rights: ['ban'], banned: false, credits_micro: 1_500_000,
        rentals: [{ id: RENTAL, kind: 'gpu', title: 'Arc', side: 'renter', state: 'active', renter_email: 'anna@example.com' }],
        shares: [{ id: RENTAL, kind: 'minipc', title: 'PC', state: 'stopped' }] },
      { id: BEN, name: 'Ben', avatar: 'https://tracker.example/lh3.googleusercontent.com/x.png', role: null, rights: null, banned: true, ban_reason: 'Spam', credits_micro: null },
    ],
  });
  const { users } = await mods.find({ who: '  Ann ' });
  assert.equal(calls[0].args.p_who, 'Ann');
  assert.deepEqual(users, [
    { id: ANNA, name: 'Anna', avatar: `data:image/png;base64,${Buffer.from('x').toString('base64')}`, role: 'mod', rights: ['ban'],
      banned: false, banReason: null, credits: 1.5, rentals: [{ id: RENTAL, kind: 'gpu', title: 'Arc', side: 'renter', state: 'active' }],
      shares: [{ id: RENTAL, kind: 'minipc', title: 'PC', state: 'stopped' }] },
    { id: BEN, name: 'Ben', avatar: null, role: null, rights: [], banned: true, banReason: 'Spam', credits: null, rentals: [], shares: [] },
  ]);
  assert.deepEqual(opened.map((u) => new URL(u).host), ['lh3.googleusercontent.com']);
  await assert.rejects(mods.find({ who: 'An' }), /at least 3 letters/);
});

test('the overview keeps "all rights taken" apart from "not about rights", and lets no other field through', async () => {
  const at = '2026-12-29T10:00:00Z';
  const { mods, calls } = makeMods({
    mods: [{ id: ANNA, name: 'Anna', avatar: null, rights: ['stop_share', 'ban'], email: 'anna@example.com' }],
    log: [
      { at, actor_name: 'Ben', action: 'add_credits', target_id: ANNA, target_name: 'Anna', amount_micro: 2_500_000, rights: null, reason: 'Sorry', email: 'x' },
      { at, actor_name: 'Ben', action: 'set_rights', target_id: null, target_name: 'Deleted account', amount_micro: null, rights: [], reason: null },
    ],
  }, {});
  assert.deepEqual(await mods.overview(), {
    mods: [{ id: ANNA, name: 'Anna', avatar: null, rights: ['ban', 'stop_share'] }],
    log: [
      { at, actorName: 'Ben', action: 'add_credits', targetId: ANNA, targetName: 'Anna', credits: 2.5, rights: null, reason: 'Sorry' },
      { at, actorName: 'Ben', action: 'set_rights', targetId: null, targetName: 'Deleted account', credits: null, rights: [], reason: '' },
    ],
  });
  assert.equal(calls[0].fn, 'mod_overview');
  assert.deepEqual(await mods.overview(), { mods: [], log: [] }, 'an answer without lists');
});

// This PC shares its graphics card for real friends' credits; the hub keeps the stop until the owner turns it on again.
function makeSharer() {
  const s = { sent: [], toasts: [], mark: 'stop-1' };
  s.engine = Object.assign(Object.create(Engine.prototype), {
    user: { id: ANNA }, identity: { deviceId: 'mine' }, hubInfo: { hub: 17, free_sharing: true, host_controls: true }, config: {},
    machine: { gpuSupported: true }, profile: {
      settings: { sharing: { minipc: {}, storage: {}, gpu: { enabled: true, shareMode: 'paid', prices: {} } } },
      updateSettings(patch) { this.settings = deepMerge(this.settings, patch); },
    },
    publishedOffers: new Set(), log() {}, emitState() {}, syncNow() {}, state: () => ({}), toast: (kind, text) => s.toasts.push(text),
    hostRole: {
      extraAdapters: new Map(), ready: () => true, graphicsBusy: () => false, ensureRunning() {},
      releaseAll: async () => { s.released = true; },
    },
    hub: {
      rpc: async (fn, args) => {
        s.sent.push([args.p_active, args.p_resume ?? null]);
        if (args.p_active && s.mark && args.p_resume !== s.mark) throw hubError('P0001', 'A moderator stopped this share.');
        if (args.p_active) s.mark = null;
        return { id: 'gpu', active: args.p_active };
      },
    },
  });
  s.engine.mods = new Mods(s.engine);
  s.sync = (mark = s.mark) => {
    s.engine.sync = { offers: [{ id: 'gpu', kind: 'gpu', share_as: 'pc', active: !mark, ...(mark ? { mod_stop: mark } : {}) }] };
    s.engine.mods.onSync();
    return s.engine.profile.settings.sharing.gpu.enabled;
  };
  s.on = () => s.engine.updateSharing({ kind: 'gpu', enabled: true, agreeHost: legal.load().hostVersion });
  return s;
}

test('a share that a moderator stopped goes off here with one message, and nobody\'s rental is ended for it', () => {
  const s = makeSharer();
  assert.deepEqual([s.sync(), s.sync()], [false, false]);
  assert.deepEqual(s.toasts, ['A moderator stopped sharing your graphics card. You can turn it on again.']);
  assert.deepEqual(s.engine.mods.status('gpu'), { kind: 'warn', text: 'A moderator stopped this share. You can turn it on again.' });
  assert.equal(s.released, undefined, 'ending rentals as the host would cost Trust Score');
});

test('only the switch turns a stopped share on again, and a slower sync does not take it off', async () => {
  const s = makeSharer();
  s.sync();
  await s.engine.publishOffers();
  assert.deepEqual(s.sent, [[false, null]], 'the app by itself never does it');
  await s.on();
  assert.deepEqual(s.sent.at(-1), [true, 'stop-1']);
  assert.equal(s.engine.mods.status('gpu'), null);
  assert.equal(s.sync('stop-1'), true, 'an older answer that still has the stop');
  await s.engine.publishOffers();
  assert.deepEqual(s.sent.at(-1), [true, null], 'sent until the hub took it, not longer');

  assert.equal(s.sync('stop-2'), false, 'stopped a second time');
  s.mark = 'stop-2';
  await s.on();
  assert.deepEqual(s.sent.at(-1), [true, 'stop-2']);
});

test('a stopped share stays on for a second try when the hub did not hear it', async () => {
  const s = makeSharer();
  s.sync();
  const { rpc } = s.engine.hub;
  s.engine.hub.rpc = async () => { throw lost(); };
  await assert.rejects(s.on(), /fetch failed/);
  assert.equal(s.sync(), true, 'the person turned it on: a sync must not turn it off');
  s.engine.hub.rpc = rpc;
  await s.engine.publishOffers();
  assert.deepEqual(s.sent, [[true, 'stop-1']]);
});
