'use strict';
// A profile's settings and secrets (engine/profile.js): settings saved by older versions are upgraded, secrets are
// encrypted with a key that Windows protects when the app runs, and damaged or foreign secret files read as missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Profile, defaultRoot } = require('../engine/profile');

const MACHINE = { cores: 8, ramGb: 16 };
let ROOT;

test.before(() => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'profile-'));
});
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// Stands in for Windows' DPAPI (Electron safeStorage): a reversible wrapping only this "user" can undo. Like the app's
// 'unprotect' (app/main/main.js), a blob Windows can't open fails with "unreadable: ...".
const protector = (user = 'me') => ({
  protect: async (text) => `${user}:${Buffer.from(text).toString('hex')}`,
  unprotect: async (blob) => {
    if (!blob.startsWith(`${user}:`)) throw new Error('unreadable: not this Windows user');
    return Buffer.from(blob.slice(user.length + 1), 'hex').toString();
  },
});

test('settings saved by an older version are upgraded once, keeping what the person chose', () => {
  const p = new Profile({ name: 'upgrade', root: ROOT });
  fs.writeFileSync(p.path('settings.json'), JSON.stringify({
    privateMode: false,
    sharing: {
      // v3: "Only RAM" was a switch on the whole-PC share; Cash credits had their own prices.
      minipc: { enabled: true, ramOnly: true, cores: 6, ramGb: 6, accepts: ['cash'], cashPrices: { cpuCoreHour: 1 }, prices: { cpuCoreHour: 3, ramGbHour: 250 } },
      // storage used to cost per GB-day: now per GB, paid once (10 x the old price, at most 100)
      storage: { enabled: true, gb: 25, acceptCashHours: true, accepts: ['cash'], prices: { storageGbDay: 0.35 } },
      gpu: { enabled: false, cashPrices: { gpuMinute: 1 }, acceptCashHours: true, prices: { gpuMinute: -2 } },
      parts: { ram: { enabled: true, ramGb: 4 } },
    },
    turbo: { folderEnabled: true },
  }));
  const s = p.loadSettings(MACHINE);
  assert.equal(s.privateMode, false, 'own choices stay');
  assert.equal(s.sharing.minipc.enabled, false, 'the whole-PC share is off: it only shared RAM before');
  assert.equal(s.sharing.minipc.cores, 4, 'its cores go back to the default');
  assert.ok(!('ramOnly' in s.sharing.minipc));
  assert.equal(s.sharing.minipc.prices.cpuCoreHour, 3);
  assert.equal(s.sharing.minipc.prices.ramGbHour, 100, 'prices above the most (100 credits) are lowered to it');
  assert.equal(s.sharing.gpu.prices.gpuMinute, 0, 'and never below 0');
  assert.deepEqual(s.sharing.storage.prices, { storageGb: 3.5 }, 'storage: per GB, paid once');
  assert.ok(!('parts' in s.sharing), '"Share a part" is gone');
  assert.ok(!('turbo' in s), 'Turbo is gone');
  for (const share of [s.sharing.minipc, s.sharing.storage, s.sharing.gpu]) {
    assert.ok(!('accepts' in share) && !('cashPrices' in share), 'Cash-credit settings are gone');
  }
  assert.ok(!('acceptCashHours' in s.sharing.storage), 'storage is paid with credits only');
  assert.equal(s.sharing.gpu.acceptCashHours, true, 'Bonus hours stay where they are allowed');
  assert.equal(s.sharing.storage.gb, 25);
  assert.deepEqual(readJson(p.path('settings.json')), s, 'the upgrade is saved');

  // Loading again changes nothing.
  const again = new Profile({ name: 'upgrade', root: ROOT }).loadSettings(MACHINE);
  assert.deepEqual(again, s);

  // A very high old storage price stops at the most; new profiles get 2 credits per GB.
  const pricey = new Profile({ name: 'pricey', root: ROOT });
  fs.writeFileSync(pricey.path('settings.json'), JSON.stringify({ sharing: { storage: { prices: { storageGbDay: 40 } } } }));
  assert.deepEqual(pricey.loadSettings(MACHINE).sharing.storage.prices, { storageGb: 100 });
  assert.deepEqual(new Profile({ name: 'fresh', root: ROOT }).loadSettings(MACHINE).sharing.storage.prices, { storageGb: 2 });
});

test('old GPU percentages are removed on disk without changing sharing, price or stop time', () => {
  const p = new Profile({ name: 'gpu-time', root: ROOT });
  const defaults = p.loadSettings(MACHINE).sharing.gpu;
  assert.ok(!('gpuTimePct' in defaults));
  for (const [enabled, gpuTimePct] of [[true, 50], [false, 75], [true, null]]) {
    const expected = { ...defaults, enabled, prices: { gpuMinute: 0.4 }, stoppingAt: enabled ? 'later' : null };
    p.updateSettings({ sharing: { gpu: { ...expected, gpuTimePct } } });
    assert.deepEqual(p.loadSettings(MACHINE).sharing.gpu, expected);
    assert.deepEqual(readJson(p.path('settings.json')).sharing.gpu, expected);
  }
});

test('saved sharing rates follow account usage and hardware without raising a price or changing the audience', () => {
  const p = new Profile({ name: 'offer-limits', root: ROOT });
  p.loadSettings(MACHINE);
  p.updateSettings({ sharing: {
    minipc: { shareMode: 'friend', prices: { cpuCoreHour: 80, ramGbHour: 100, diskGbDay: 0 } },
    gpu: { prices: { gpuMinute: 50 } },
  } });
  p.limitSavedPrices({ ...MACHINE, gpuName: 'NVIDIA GeForce RTX 4090', ramType: 'DDR5' }, { use_days: 7 });
  const rates = () => readJson(p.path('settings.json')).sharing;
  assert.equal(rates().minipc.prices.cpuCoreHour, 50);
  assert.equal(rates().minipc.prices.ramGbHour, 100);
  assert.equal(rates().gpu.prices.gpuMinute, 8.333333);
  p.limitSavedPrices({ ...MACHINE, gpuName: 'AMD Radeon RX 7900', ramType: 'DDR4' }, { use_days: 6 });
  const { minipc, gpu } = rates();
  assert.equal(minipc.shareMode, 'friend');
  assert.deepEqual(minipc.prices, { cpuCoreHour: 20, ramGbHour: 50, diskGbDay: 0, netGb: 0.5 });
  assert.equal(gpu.prices.gpuMinute, 4.166666);
  p.limitSavedPrices(MACHINE, { use_days: 7 });
  assert.deepEqual(rates().minipc, minipc);
});

test('V0.0.2.0: Private mode that was on before is switched off once (faster response time); a later choice stays', () => {
  const p = new Profile({ name: 'private', root: ROOT });
  fs.writeFileSync(p.path('settings.json'), JSON.stringify({ privateMode: true }));
  const s = p.loadSettings(MACHINE);
  assert.equal(s.privateMode, false);
  assert.equal(p.switchedToFast, true, 'the engine tells the person once');
  assert.equal(readJson(p.path('settings.json')).privateMode, false, 'saved');
  p.updateSettings({ privateMode: true });
  const again = new Profile({ name: 'private', root: ROOT });
  assert.equal(again.loadSettings(MACHINE).privateMode, true, 'turned on again: it stays on');
  assert.ok(!again.switchedToFast);
  assert.equal(new Profile({ name: 'fresh-private', root: ROOT }).loadSettings(MACHINE).privateMode, false, 'off for new profiles');
});

test('changing one setting keeps the others', () => {
  const p = new Profile({ name: 'merge', root: ROOT });
  p.loadSettings(MACHINE);
  p.updateSettings({ sharing: { minipc: { enabled: true, prices: { ramGbHour: 0.75 } } } });
  p.updateSettings({ sharing: { minipc: { cores: 3 } }, startWithWindows: true });
  const s = new Profile({ name: 'merge', root: ROOT }).loadSettings(MACHINE);
  assert.deepEqual(s.sharing.minipc.prices, { cpuCoreHour: 1, ramGbHour: 0.75, diskGbDay: 0.2, netGb: 0.5 });
  assert.equal(s.sharing.minipc.enabled, true);
  assert.equal(s.sharing.minipc.cores, 3);
  assert.equal(s.startWithWindows, true);
  assert.equal(s.sharing.storage.folder, p.path('shared-storage'));
});

test('secrets are encrypted on disk; a damaged file, another profile\'s file or a missing one read as missing', async () => {
  const p = new Profile({ name: 'vault', root: ROOT });
  await p.unlockSecrets(null);
  const session = { token: 'super-secret-session-token', refresh_token: 'r-123', user: 'alice@example.com' };
  p.writeSecret('session', session);
  const file = p.path('secrets', 'session.bin');
  const raw = fs.readFileSync(file);
  for (const plain of ['super-secret', 'r-123', 'alice@example.com', 'token']) assert.ok(!raw.includes(plain), plain);
  assert.deepEqual(p.readSecret('session'), session);
  p.writeSecret('session', session);
  assert.ok(!fs.readFileSync(file).equals(raw), 'a fresh random IV every write');
  const reopened = new Profile({ name: 'vault', root: ROOT });
  await reopened.unlockSecrets(null);
  assert.deepEqual(reopened.readSecret('session'), session, 'the same profile opens it again after a restart');

  const damaged = Buffer.from(fs.readFileSync(file));
  damaged[damaged.length - 1] ^= 1;
  fs.writeFileSync(file, damaged);
  assert.equal(p.readSecret('session', 'none'), 'none', 'tampering is detected (AES-GCM)');

  const other = new Profile({ name: 'vault2', root: ROOT });
  await other.unlockSecrets(null);
  other.writeSecret('session', { token: 'bob' });
  fs.copyFileSync(other.path('secrets', 'session.bin'), file);
  assert.equal(p.readSecret('session', null), null, "another profile's secret does not open with this key");

  p.deleteSecret('session');
  assert.equal(p.readSecret('session', 'gone'), 'gone');
  p.deleteSecret('session'); // deleting twice is fine
  assert.throws(() => new Profile({ name: '..\\escape', root: ROOT }), /bad profile name/);
  assert.throws(() => new Profile({ name: 'a/b', root: ROOT }), /bad profile name/);
});

test('the secret key is protected by Windows in the app, and a key from before that is upgraded', async () => {
  const p = new Profile({ name: 'dpapi', root: ROOT });
  await p.unlockSecrets(null);
  p.writeSecret('accounts', { list: [{ id: 'a' }] });
  assert.equal(readJson(p.path('master.key')).protected, false, 'headless (tests): a plain key');

  // The app starts with Windows protection: the same key is kept (secrets still open) and saved protected.
  const inApp = new Profile({ name: 'dpapi', root: ROOT });
  await inApp.unlockSecrets(protector());
  assert.deepEqual(inApp.readSecret('accounts'), { list: [{ id: 'a' }] });
  const stored = readJson(inApp.path('master.key'));
  assert.equal(stored.protected, true);
  assert.ok(!stored.data.includes(p.secretKey.toString('base64')), 'the key itself is not on disk');

  const next = new Profile({ name: 'dpapi', root: ROOT });
  await next.unlockSecrets(protector());
  assert.deepEqual(next.readSecret('accounts'), { list: [{ id: 'a' }] });

  // The app too busy to answer is not a lost key: the start stops and nothing changes, so the next start opens it.
  const keyBefore = fs.readFileSync(next.path('master.key'), 'utf8');
  const busy = { unprotect: async () => { throw new Error('unprotect timed out'); }, protect: protector().protect };
  await assert.rejects(new Profile({ name: 'dpapi', root: ROOT }).unlockSecrets(busy), /timed out/);
  assert.equal(fs.readFileSync(next.path('master.key'), 'utf8'), keyBefore);

  // Windows can't open the key (another Windows user, or its part of the lock was lost when the PC went off right
  // after the first start): those secrets are never used. FastCompute starts with a new key (sign in again) instead of
  // not starting at all, and keeps the old key file beside it.
  const lost = new Profile({ name: 'dpapi', root: ROOT });
  await lost.unlockSecrets(protector('someone-else'));
  assert.match(lost.lostKey, /unreadable/);
  assert.equal(lost.readSecret('accounts', null), null, "someone else's secrets are not opened");
  assert.ok(fs.readdirSync(path.dirname(lost.path('master.key'))).some((f) => f.startsWith('master.key.unreadable-')), 'the old key file is kept');
  lost.writeSecret('accounts', { list: [{ id: 'b' }] });
  const after = new Profile({ name: 'dpapi', root: ROOT });
  await after.unlockSecrets(protector('someone-else'));
  assert.equal(after.lostKey, null);
  assert.deepEqual(after.readSecret('accounts'), { list: [{ id: 'b' }] }, 'the new key works at the next start');
});
