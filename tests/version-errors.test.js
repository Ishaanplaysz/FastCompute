'use strict';
// App versions (engine/version.js), hub errors in plain words (engine/hub/errors.js) and the engine's conversions
// between what the UI shows (credits, camelCase) and what the hub stores (micro-credits, snake_case).
const test = require('node:test');
const assert = require('node:assert/strict');
const { APP_VERSION, versionParts, compareVersions } = require('../engine/version');
const { hubError } = require('../engine/hub/errors');
const { pricesToMicro, pricesFromMicro, specFromDb } = require('../engine/engine');

const UPDATING = 'FastCompute is being updated. Please try again in a few minutes.';

test('versionParts reads 1 to 4 numeric parts, with or without a V', () => {
  assert.deepEqual(versionParts('0.0.1.4'), [0, 0, 1, 4]);
  assert.deepEqual(versionParts('V0.0.1.4'), [0, 0, 1, 4]);
  assert.deepEqual(versionParts('v2'), [2]);
  assert.deepEqual(versionParts('  0.0.1.10  '), [0, 0, 1, 10]);
  assert.deepEqual(versionParts('007.99999'), [7, 99999]);
  assert.ok(versionParts(APP_VERSION), `the app's own version ${APP_VERSION} must be readable (updater, hub header)`);
});

test('versionParts refuses anything that is not a plain version', () => {
  const bad = [null, undefined, '', ' ', 'V', 'VV1', 'latest', '1.2.3.4.5', '1..2', '.1', '1.', '1.2a', '-1.2', '1,2',
    '123456.1', '1 .2', 'V 1.2', '0.0.1.4-beta', '0.0.1.4 x', {}, []];
  for (const v of bad) assert.equal(versionParts(v), null, JSON.stringify(v));
});

test('compareVersions compares part by part as numbers, not as text', () => {
  assert.equal(compareVersions('0.0.1.10', '0.0.1.9'), 1);
  assert.equal(compareVersions('0.0.1.9', '0.0.1.10'), -1);
  assert.equal(compareVersions('0.0.2', '0.0.1.99'), 1);
  assert.equal(compareVersions('1', '1.0.0.0'), 0, 'missing parts count as 0');
  assert.equal(compareVersions('V0.0.1.4', '0.0.1.4'), 0);
  assert.equal(compareVersions('0.0.1.4', '0.0.1.5'), -1);
  const sorted = ['0.0.1', '0.0.1.2', '0.0.1.9', '0.0.1.10', '0.0.2', '0.1', '1.0.0.1', '10'];
  const shuffled = [sorted[4], sorted[7], sorted[0], sorted[3], sorted[6], sorted[1], sorted[5], sorted[2]];
  assert.deepEqual([...shuffled].sort(compareVersions), sorted);
});

test('an unreadable version counts as 0, older than every real version', () => {
  assert.equal(compareVersions('garbage', '0.0.0.1'), -1);
  assert.equal(compareVersions('0.0.1.4', 'nonsense'), 1);
  assert.equal(compareVersions('garbage', '0'), 0);
  assert.equal(compareVersions(null, undefined), 0);
});

test('a function the hub does not have means the hub is being updated', () => {
  // Supabase (PostgREST) says PGRST202; the local hub says "unknown function <name>".
  for (const [code, text] of [
    ['PGRST202', 'Could not find the function public.list_offers(p_kind, p_limit) in the schema cache'],
    [null, 'Could not find the function public.hub_info without parameters in the schema cache'],
    [null, 'unknown function list_trust_events'],
  ]) {
    const e = hubError(code, text);
    assert.equal(e.hubOld, true, text);
    assert.equal(e.message, UPDATING);
    assert.equal(e.detail, text, 'the real reason is kept for the log');
    assert.equal(e.outOfSupport, undefined);
  }
  assert.equal(hubError(null, 'call ensure_profile first, unknown function later').hubOld, undefined,
    'only a message that starts with "unknown function" means a missing function');
});

test('an app that is too old is out of support, by the hint or by the words', () => {
  const words = 'This version of FastCompute (V0.0.1.2) is out of support. Please update to the newest version (V0.0.1.4) to keep '
    + 'using FastCompute: https://github.com/Ishaanplaysz/FastCompute/releases/latest';
  const byHint = hubError('42501', words, 'out_of_support');
  assert.equal(byHint.outOfSupport, true);
  assert.equal(byHint.code, '42501');
  assert.equal(byHint.message, words, 'the hub\'s own words are shown in the update popup');
  assert.equal(hubError(null, words).outOfSupport, true, 'the local hub sends no hint');
  assert.equal(hubError('P0001', 'something else', 'out_of_support').outOfSupport, true);
  assert.equal(hubError('P0001', 'something else').outOfSupport, undefined);
  assert.equal(byHint.tooOldToRentShare, undefined, 'out of support is not "view only"');
});

test('an app too old to rent or share is "view only" (hub v15), by the hint or by the words, and not out of support', () => {
  const words = "This version of FastCompute (V0.0.2.0) can't rent or share any more. Please update to V0.0.2.1 to rent and share again.";
  const byHint = hubError('P0001', words, 'too_old_to_rent_share');
  assert.equal(byHint.tooOldToRentShare, true);
  assert.equal(byHint.outOfSupport, undefined, 'no update popup: only renting and sharing stop');
  assert.equal(byHint.message, words, "the hub's own words");
  assert.equal(hubError(null, words).tooOldToRentShare, true, 'the words alone (no hint) say it too');
  assert.equal(hubError(null, words.replace("can't", 'can’t')).tooOldToRentShare, true);
  assert.equal(hubError('P0001', 'Nope.', 'too_old_to_rent_share').tooOldToRentShare, true, 'the hint alone');
  assert.equal(hubError('P0001', 'You cannot rent from yourself.').tooOldToRentShare, undefined);
});

test('bans: a banned account and a blocked internet connection are told apart', () => {
  const account = hubError('42501', 'This Google account is banned from FastCompute for ad farming. If you think this is a mistake, '
    + 'write to Support.FastCompute@gmail.com.');
  assert.equal(account.blocked, 'account');
  for (const text of [
    'FastCompute is blocked on this internet connection until 07 Mar 2027 because of ad farming. If you think this is a mistake, write to x.',
    'FastCompute is blocked on this internet connection permanently because of ad farming. If you think this is a mistake, write to x.',
  ]) assert.equal(hubError('42501', text).blocked, 'ip', text);

  const plain = hubError('P0001', 'No host has that much free right now.');
  assert.equal(plain.message, 'No host has that much free right now.');
  assert.equal(plain.code, 'P0001');
  for (const flag of ['blocked', 'outOfSupport', 'hubOld', 'tooOldToRentShare']) assert.equal(plain[flag], undefined, flag);
  assert.equal(hubError().message, 'The FastCompute hub had a problem.');
  assert.equal(hubError('P0001', '').message, 'The FastCompute hub had a problem.');
});

test('prices go to the hub in micro-credits, between 0 and 100 credits', () => {
  assert.deepEqual(pricesToMicro('minipc', { cpuCoreHour: 1.5, ramGbHour: 0.29, diskGbDay: 0, netGb: 0.1 }),
    { cpu_core_h: 1_500_000, ram_gb_h: 290_000, disk_gb_day: 0, net_gb: 100_000 });
  assert.deepEqual(pricesToMicro('minipc', { cpuCoreHour: 5000, ramGbHour: -3, diskGbDay: 'lots', netGb: null }),
    { cpu_core_h: 100_000_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  assert.deepEqual(pricesToMicro('minipc', { cpuCoreHour: 2 }), { cpu_core_h: 2_000_000 }, 'prices not given are not sent');
  assert.deepEqual(pricesToMicro('minipc', { gpuMinute: 1, storageGb: 1 }), {}, 'another kind\'s prices are ignored');
  // Per GB per 30 days (once on v10-v14), plus a daily price for hubs older than v10.
  assert.deepEqual(pricesToMicro('storage', { storageGb: 2 }), { gb: 2_000_000, gb_day: 200_000 });
  assert.deepEqual(pricesToMicro('gpu', { gpuMinute: 0.1 }), { gpu_min: 100_000 });
  assert.deepEqual(pricesToMicro('gpu', undefined), {});
});

test('hub prices preserve microcredits for checkout and sizes use camelCase', () => {
  assert.deepEqual(pricesFromMicro('minipc', { cpu_core_h: 1_234_567, ram_gb_h: 500_000, disk_gb_day: 200_000, net_gb: 5_000 }),
    { cpuCoreHour: 1.234567, ramGbHour: 0.5, diskGbDay: 0.2, netGb: 0.005 });
  assert.equal(pricesFromMicro('storage', { gb: 5_000 }).storageGb * 1000, 5, 'rounding the unit rate to a cent would double this quote');
  assert.deepEqual(pricesToMicro('gpu', pricesFromMicro('gpu', { gpu_min: 1_234 })), { gpu_min: 1_234 });
  assert.deepEqual(pricesFromMicro('gpu', { gpu_min: 100_000 }), { gpuMinute: 0.1 });
  assert.deepEqual(pricesFromMicro('storage', {}), { storageGb: 0 });
  assert.deepEqual(pricesFromMicro('storage', { gb: 3_000_000, gb_day: 300_000 }), { storageGb: 3 });
  assert.deepEqual(pricesFromMicro('storage', { gb_day: 200_000 }), { storageGb: 2 }, 'hubs before v10: 10 x the GB-day price');
  assert.equal(pricesFromMicro('minipc', null), null, 'an offer without prices (an old Cash-only offer) has none');
  assert.equal(pricesFromMicro('minipc', 'free'), null);
  // A round trip keeps every price the UI can set (2 decimals).
  const ui = { cpuCoreHour: 12.34, ramGbHour: 0.01, diskGbDay: 99.99, netGb: 100 };
  assert.deepEqual(pricesFromMicro('minipc', pricesToMicro('minipc', ui)), ui);

  assert.deepEqual(specFromDb({ cores: '2', ram_gb: 4, disk_gb: 10, gb: 0, slots: 2, extra: 9 }),
    { cores: 2, ramGb: 4, diskGb: 10, gb: 0, slots: 2 });
  assert.deepEqual(specFromDb(), {});
});
