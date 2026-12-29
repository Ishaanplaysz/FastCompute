'use strict';
// The drive guard (engine/roles/drive-guard.js): rented PCs can't fill up the real drive of the PC they run on. The drive,
// the PCs, the clock and the hub are stand-ins: no virtual machine, no big files, no internet.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { duplexPair } = require('node:stream');
const { newSshKey } = require('../engine/identity');
const { readStatus } = require('../engine/net/secure-channel');
const { HCS_GPU, DRIVE_LOW, DRIVE_ENDED, DRIVE_ENDED_HOST, DRIVE_WAIT, hostText } = require('../engine/roles/common');
const { limits } = require('../engine/roles/drive-guard');
const { FakeMiniPC } = require('../engine/roles/fake-minipc');
const { HostRole } = require('../engine/roles/host');
const { RenterRole } = require('../engine/roles/renter');
const { writeJson } = require('../engine/util');
const { appDataDir } = require('../engine/vm/paths');

const GB = 1e9;
const LIMIT = { timeout: 30_000 };
const KEY = newSshKey('renter').public;

fs.mkdirSync(path.join(appDataDir(), 'test'), { recursive: true });
const base = fs.mkdtempSync(path.join(appDataDir(), 'test', 'drive-guard-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
};
async function until(what, done) {
  for (const end = Date.now() + 10_000; !done();) {
    assert.ok(Date.now() < end, what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const room = (freeGb, totalGb = 500) => ({ bsize: 1000, blocks: totalGb * 1e6, bavail: freeGb * 1e6 });

// A PC that is shared, with a 500 GB drive: nobody new under 8 GB free, open again from 10 GB, nearly full under 5 GB.
function makeHost(t, { sharing = { minipc: { enabled: true } }, offers = [], config = { packaged: true } } = {}) {
  const dir = fs.mkdtempSync(path.join(base, 'host-'));
  const s = { free: 100, now: Date.now(), asked: 0, answer: null, offline: false, hub: [], toasts: [], published: 0 };
  const engine = {
    log() {}, emit() {}, config, sync: { offers }, identity: { deviceId: 'd', device: { public: 'host' } },
    toast: (kind, text) => s.toasts.push(text),
    syncNow: () => s.hub.push('sync'),
    hub: {
      rpc: async (fn, { p_rental: id, p_usage: usage }) => {
        s.hub.push([fn, id, ...(usage ? [Math.round(usage.run_s)] : [])]);
        if (s.offline) throw new Error('no internet');
      },
    },
    profile: { path: (...p) => path.join(dir, ...p), folder: (...p) => path.join(dir, ...p), settings: { sharing } },
  };
  const host = s.host = Object.assign(new HostRole(engine), {
    address: {}, baseImage: { state: 'ready' }, ensureRunning() {}, prepareImages() {}, waitForOldGpuPc() {},
  });
  const guard = s.guard = Object.assign(host.driveGuard, {
    now: () => s.now,
    wait: async (ms) => {
      s.now += ms;
      s.hub.push(`${ms / 1000} s`);
    },
    used: async (e) => e.bytes,
    statfs: async (folder) => {
      s.asked += 1;
      return s.answer ? s.answer(folder) : room(s.free);
    },
  });
  host.on('ready-changed', () => { s.published += 1; });
  t.after(async () => {
    await host.stop();
    assert.deepEqual([guard.on, guard.timer, host.listenerCount('changed')], [false, null, 0]);
  });
  s.start = async () => {
    host.start();
    await settle();
  };
  s.changed = async () => {
    host.emit('changed');
    await settle();
  };
  // A rented PC that runs, and was last paid for a minute ago.
  s.rent = (id, bytes = 10 * GB) => {
    const vm = { stopped: [], stats: async () => ({ cpuSeconds: 30, ramGb: 2, diskGb: 5 }), stop: async (o) => { vm.stopped.push(o.timeoutMs); } };
    const e = { id, epoch: 1, os: 'terminal', state: 'running', text: 'Running', cpuMark: 0, markAt: Date.now() - 60_000, bytes, vm };
    host.hosting.push({ rental_id: id, kind: 'minipc', role: 'main', state: 'active', epoch: 1, spec: { cores: 1, ram_gb: 2 } });
    host.vms.set(id, e);
    return e;
  };
  // Its rental is over: the PC and its files are gone.
  s.gone = (id) => {
    host.vms.delete(id);
    host.hosting = host.hosting.filter((r) => r.rental_id !== id);
  };
  // Some seconds later: this many GB are free now, and the PCs wrote this many.
  s.later = async (seconds, free, wrote = {}) => {
    s.now += seconds * 1000;
    s.free = free;
    for (const [id, gb] of Object.entries(wrote)) host.vms.get(id).bytes += gb * GB;
    await guard.check();
    await settle();
  };
  s.ended = () => [...host.vms.values()].filter((e) => e.text === DRIVE_ENDED).map((e) => e.id);
  return s;
}

test('little room: nobody new can rent here, until there is clearly more room', LIMIT, async (t) => {
  for (const total of [64, 128, 256, 512, 1000, 4000]) {
    const { full, low, open } = limits(total * GB);
    assert.ok(full >= 3 * GB && low > full && open > low && open <= 10 * GB, `${total} GB: sharing leaves 10 GB free, so that is always enough`);
  }

  const s = makeHost(t);
  const { host } = s;
  await s.start();
  const seen = () => [host.ready('minipc'), host.statusFor('minipc').text === DRIVE_LOW, s.published, s.toasts.length];
  assert.deepEqual(seen(), [true, false, 0, 0]);
  await s.later(20, 8);
  assert.deepEqual(seen(), [true, false, 0, 0]);
  await s.later(20, 7.9);
  assert.deepEqual(seen(), [false, true, 1, 1]);
  assert.deepEqual([host.statusFor('minipc').kind, s.toasts], ['warn', [DRIVE_LOW]]);
  for (const free of [8.1, 9.9, 7]) await s.later(20, free);
  assert.deepEqual(seen(), [false, true, 1, 1], 'it does not go on and off');
  await s.later(20, 10);
  assert.deepEqual(seen(), [true, false, 2, 1]);
});

test('little room: a new PC waits, but one that is here already or brings its files may start', LIMIT, async (t) => {
  const s = makeHost(t);
  const { host } = s;
  host.bootVm = async () => {};
  const start = (id, key = KEY) => host.vmEntry({ rental_id: id, epoch: 1, spec: { ram_gb: 2 } }, key, 'terminal').id;
  await s.start();
  await s.later(20, 7);
  assert.throws(() => start('new'), { message: DRIVE_WAIT });
  assert.deepEqual([host.vms.size, fs.existsSync(host.metaFile('new'))], [0, false]);

  writeJson(host.metaFile('saved'), { renterKey: KEY, os: 'terminal', epoch: 1 });
  assert.equal(start('saved', null), 'saved', 'FastCompute was opened again');
  for (const id of ['moved', 'late']) {
    fs.mkdirSync(path.dirname(host.backupFile(id)), { recursive: true });
    fs.writeFileSync(host.backupFile(id), 'its files');
  }
  assert.equal(start('moved'), 'moved');
  await s.later(20, 5.9);
  assert.throws(() => start('late'), { message: DRIVE_WAIT }, 'the drive would be nearly full at once');
  await s.later(20, 10);
  assert.equal(start('new'), 'new');
});

test('nearly full: the PC that wrote the most is turned off once, and its renter pays nothing after that', LIMIT, async (t) => {
  const s = makeHost(t);
  const { host } = s;
  const [slow, fast, big] = [s.rent('slow'), s.rent('fast'), s.rent('big', 200 * GB)];
  await s.start();
  await s.later(20, 9, { slow: 2, fast: 5 });
  assert.deepEqual([s.ended(), s.toasts], [[], []]);
  await s.later(20, 4.9, { slow: 2.1, fast: 2 });
  assert.deepEqual(s.ended(), ['fast'], 'the last 5 minutes count, not the last look');
  assert.equal(fast.state, 'error');
  assert.equal(fast.vm.stopped.length, 1);
  assert.deepEqual([slow, big].map((e) => [e.state, e.vm.stopped]), [['running', []], ['running', []]]);
  assert.deepEqual(s.toasts, [DRIVE_LOW, DRIVE_ENDED_HOST]);
  assert.deepEqual(s.hub, [['report_usage', 'fast', 60], '8 s', ['end_rental', 'fast'], 'sync'], 'first its renter can read why');

  // Its files are still there for a moment, and its renter's app asks for it.
  await s.later(5, 4.8, { slow: 0.1 });
  await s.later(5, 4.7, { slow: 0.1 });
  assert.throws(() => host.vmEntry(host.findRental('fast'), KEY, 'terminal'), { message: DRIVE_ENDED });
  fast.markAt = Date.now() - 60_000;
  assert.equal(await host.reportOne(host.findRental('fast')), null);
  assert.deepEqual([s.ended(), fast.state, fast.vm.stopped.length, s.hub.length, s.toasts.length], [['fast'], 'error', 1, 4, 2]);

  s.gone('fast');
  await s.later(5, 12);
  assert.deepEqual([s.ended(), host.ready('minipc'), slow.state], [[], true, 'running']);
});

test('nearly full: a PC gets the normal time to shut down, or less when the drive would be full before', LIMIT, async (t) => {
  for (const [seconds, ms] of [[40, 20_000], [2, 1950], [0.1, 1000]]) {
    const s = makeHost(t);
    const pc = s.rent('pc');
    await s.start();
    await s.later(20, 8.9);
    await s.later(seconds, 4.9, { pc: 4 });
    assert.deepEqual(pc.vm.stopped, [ms], `4 GB in ${seconds} s`);
  }
});

test('nearly full: another PC only when a new look says that it is still needed', LIMIT, async (t) => {
  const s = makeHost(t);
  s.rent('a');
  const b = s.rent('b');
  s.rent('c');
  await s.start();
  await s.later(20, 4, { a: 9, b: 8 });
  assert.deepEqual(s.ended(), ['a']);
  s.gone('a');
  await s.later(5, 4.5);
  assert.deepEqual(s.ended(), [], 'b wrote nothing since then');
  await s.later(5, 4.2, { b: 0.3 });
  assert.deepEqual(s.ended(), ['b']);

  // The hub doesn't answer, so b's files stay. c goes on, but not until the drive is full.
  await s.later(5, 3.9, { c: 0.3 });
  await s.later(5, 2.1, { c: 1.8 });
  assert.deepEqual(s.ended(), ['b']);
  await s.later(5, 1.9, { c: 0.2 });
  assert.deepEqual([s.ended(), b.vm.stopped.length], [['b', 'c'], 1]);
});

test('nearly full because of something else: no PC is turned off for a few MB, until every byte counts', LIMIT, async (t) => {
  const s = makeHost(t);
  s.rent('pc');
  s.rent('quiet');
  await s.start();
  for (const free of [4, 2, 1.1]) await s.later(20, free, { pc: 0.01 });
  assert.deepEqual([s.ended(), s.toasts], [[], [DRIVE_LOW]]);
  await s.later(20, 0.9, { pc: 0.01 });
  assert.deepEqual(s.ended(), ['pc']);
});

test('nearly full without internet: the PC is off at once, and the hub is told again every minute', LIMIT, async (t) => {
  const s = makeHost(t);
  s.rent('pc');
  await s.start();
  s.offline = true;
  await s.later(20, 4, { pc: 5 });
  const told = () => s.hub.splice(0).filter((x) => x[0] === 'end_rental').length;
  assert.deepEqual([s.ended(), told()], [['pc'], 1]);
  await s.later(30, 4);
  assert.equal(told(), 0);
  await s.later(31, 4);
  assert.equal(told(), 1);
  s.offline = false;
  await s.later(61, 4);
  assert.deepEqual(s.hub, [['report_usage', 'pc', 60], ['end_rental', 'pc'], 'sync'], 'with the last minute it ran');
});

test('nearly full while a PC still starts: it says why, and does not start again', LIMIT, async (t) => {
  const s = makeHost(t, { config: { fakeVm: true } }); // (only so that the PC is a pretend one: the test does the looks)
  let starts = false;
  t.mock.method(FakeMiniPC.prototype, 'start', function start() {
    starts = true;
    return new Promise((_, reject) => { this.stop = async () => reject(new Error('start aborted by stop()')); });
  });
  const pc = { rental_id: 'pc', kind: 'minipc', role: 'main', state: 'starting', epoch: 1, spec: { ram_gb: 2 } };
  s.host.hosting = [pc];
  s.host.start();
  const e = Object.assign(s.host.vmEntry(pc, KEY, 'terminal'), { bytes: 0 });
  await until('it starts', () => starts);
  assert.equal(e.state, 'booting');
  await s.later(0, 9);
  await s.later(5, 4, { pc: 5 });
  await until('it is off', () => !e.booting && s.hub.length === 3);
  assert.deepEqual([e.state, e.text, s.hub], ['error', DRIVE_ENDED, ['8 s', ['end_rental', 'pc'], 'sync']]);
  assert.throws(() => s.host.vmEntry(pc, KEY, 'terminal'), { message: DRIVE_ENDED });
});

test('a look that fails or hangs stops nothing, and they never pile up', LIMIT, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = makeHost(t);
  const pc = s.rent('pc');
  const pass = async (times) => {
    for (; times; times--) {
      s.now += 20_000;
      t.mock.timers.tick(20_000);
      await settle();
    }
    return s.asked;
  };
  await s.start();
  assert.equal(await pass(1), 2);
  pc.bytes += 50 * GB;
  s.answer = async () => { throw new Error('the drive is asleep'); };
  assert.equal(await pass(5), 7);
  s.answer = async () => ({});
  assert.equal(await pass(1), 8);
  let late;
  s.answer = () => new Promise((resolve) => { late = resolve; });
  assert.equal(await pass(10), 9, 'one question, however long the drive takes');
  s.answer = null;
  late(room(0.1));
  await settle();
  assert.deepEqual([s.ended(), s.guard.low, s.toasts], [[], false, []], 'that answer is too old');

  s.free = 4;
  await pass(1);
  assert.deepEqual([s.asked, s.ended()], [10, ['pc']], 'then it works again');
});

test('it looks only while this PC is shared or a rented PC runs, and more often with little room', LIMIT, async (t) => {
  const real = makeHost(t);
  await real.start();
  assert.equal(real.guard.timer.hasRef(), false, 'it does not keep FastCompute open');
  await real.host.stop(); // (its timers are real ones, so before the pretend ones)

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = makeHost(t);
  const { host, guard } = s;
  const { minipc } = host.sharing;
  const asks = async (ms) => {
    const before = s.asked;
    t.mock.timers.tick(ms);
    await settle();
    return s.asked - before;
  };
  minipc.enabled = false;
  await s.start();
  assert.deepEqual([guard.timer, await asks(60_000)], [null, 0]);
  minipc.enabled = true;
  await s.changed();
  assert.deepEqual([s.asked, await asks(19_999), await asks(1)], [1, 0, 1]);

  s.rent('pc');
  minipc.enabled = false;
  s.free = 6;
  await s.changed();
  assert.deepEqual([await asks(20_000), await asks(2000), await asks(2000)], [1, 1, 1], 'not shared any more, but someone still uses a PC');
  s.gone('pc');
  assert.deepEqual([await asks(2000), guard.timer, await asks(60_000)], [0, null, 0], 'also when nobody says that it changed');
  assert.equal(guard.low, false);
});

test('extra space on another drive: a full one ends the PC that writes there, but new PCs still fit on this one', LIMIT, async (t) => {
  const s = makeHost(t);
  const [here, there] = [s.rent('here'), s.rent('there')];
  there.vm.extraDisk = 'Q:\\space\\disk.qcow2';
  const other = { free: 50 };
  s.answer = async (folder) => (folder === 'Q:\\space' ? room(other.free, 200) : room(100));
  s.guard.used = async (e, drive) => (drive === 'q:\\' ? e.there ?? 0 : e.bytes);
  await s.start();
  other.free = 2.9;
  there.there = 47 * GB;
  await s.later(20, 100, { here: 60 });
  assert.deepEqual([s.ended(), here.state, s.host.ready('minipc')], [['there'], 'running', true]);
  assert.equal(s.host.statusFor('minipc').kind, 'info', 'nothing is broken, and the words for its renter are not for the host');
});

test('a PC\'s files are counted where they are', LIMIT, async (t) => {
  const { host, guard } = makeHost(t);
  delete guard.used;
  const file = (bytes, ...p) => {
    const to = host.engine.profile.path(...p);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, 'x'.repeat(bytes));
    return to;
  };
  file(3000, 'vms', 'pc', 'root.qcow2');
  file(200, 'vms', 'pc', 'swap.qcow2');
  file(10, 'vms', 'other', 'root.qcow2');
  const e = { id: 'pc', vm: { extraDisk: file(4, 'store', 'disk.qcow2') } };
  assert.equal(await guard.used(e, guard.home()), 3204);
  assert.equal(await guard.used(e, 'q:\\'), 0);
  assert.equal(await guard.used({ id: 'not made yet', vm: {} }, guard.home()), 0);
});

test('little room: copies of rented PCs\' disks wait too, here and for another PC', LIMIT, async (t) => {
  const s = makeHost(t);
  const { host } = s;
  const e = s.rent('pc');
  const data = host.engine.profile.path('vms', 'pc', 'data.qcow2');
  fs.mkdirSync(path.dirname(data), { recursive: true });
  fs.writeFileSync(data, 'x'.repeat(5000));
  e.vm.backupDataDisk = async () => { throw new Error('it starts'); };
  const send = () => host.shipBackup(e, host.findRental('pc'), {});
  const get = async () => {
    const [mine, theirs] = duplexPair();
    theirs.write(`${JSON.stringify({ size: 5000, sha256: 'a'.repeat(64) })}\n`);
    host.receiveBackup(mine, { rental_id: 'copy', spec: { disk_gb: 1 } }).catch(() => {});
    await settle();
    const taken = fs.existsSync(path.dirname(host.backupFile('copy')));
    if (!taken) assert.deepEqual(await readStatus(theirs), { ok: false, message: 'no room for a copy right now' });
    theirs.end();
    await settle();
    return taken;
  };
  await s.start();
  await s.later(20, 8.000004);
  await assert.rejects(send(), { message: 'no room for a copy right now' });
  assert.equal(await get(), false);
  await s.later(20, 8.000005);
  await assert.rejects(send(), { message: 'it starts' });
  assert.equal(await get(), true);
});

test('little room: a friend\'s PC with this PC\'s graphics card goes on, although the offer is off', LIMIT, async (t) => {
  const prices = { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 };
  const friend = { enabled: true, shareMode: 'friend' };
  const offers = ['minipc', 'gpu'].map((kind) => ({ id: kind, kind, share_as: 'pc', friend_only: true, active: true, friend_name: 'Friend', prices }));
  const s = makeHost(t, { sharing: { minipc: friend, gpu: friend }, offers });
  const { host } = s;
  const pc = {
    rental_id: 'p', kind: 'minipc', purpose: 'minipc', edition: 'desktop', epoch: 1, state: 'active', role: 'main', pay_with: 'platform',
    offer_id: 'minipc', spec: { ram_gb: 4 }, backup: false, prices, renter_pubkey: 'renter', renter_name: 'Friend',
    main: { online: true, pubkey: 'host', alias: 'A', address: { onion: 'a.onion' } },
  };
  const binding = { backend: HCS_GPU, pc: 'p', epoch: 1, offer: 'minipc', host: 'A', hostKey: 'host', renterKey: 'renter' };
  const may = () => !!host.graphicsHostLease(pc, binding, HCS_GPU);
  await s.start();
  assert.equal(may(), true);
  await s.later(20, 7);
  offers[0].active = false; // (engine.js did that: host.ready() says no)
  assert.equal(may(), false, 'a new one');
  writeJson(host.metaFile('p'), {});
  assert.equal(may(), true);
  await s.later(20, 11);
  assert.equal(may(), true, 'the hub\'s list can be a bit old');
  s.now += 6 * 60_000;
  assert.equal(may(), false, 'the offer is off for another reason');
});

test('renter: reads why the PC waits or stopped, and is told only once that it stopped', LIMIT, async (t) => {
  const wait = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => wait(fn, Math.min(ms, 20), ...args)); // (the app's own waiting takes no time)
  const toasts = [];
  const role = new RenterRole(Object.assign(new EventEmitter(), {
    config: {}, log() {}, syncNow() {}, toast: (kind, text) => toasts.push(text),
    identity: { deviceId: 'me', device: { public: 'renter' }, renterSsh: newSshKey('renter') },
    profile: { readSecret: (name, none) => none, writeSecret() {} },
  }));
  role.started = true;
  t.after(() => role.stop());
  const answers = [DRIVE_WAIT, DRIVE_ENDED, DRIVE_ENDED];
  role.openTunnel = async () => {
    if (!answers.length) return new Promise(() => {});
    throw new Error(hostText(answers.shift())); // (what common.js makes of the host's answer)
  };
  role.onSync({ renting: [{
    rental_id: 'p', kind: 'minipc', purpose: 'minipc', epoch: 1, state: 'active', spec: {}, prices: {}, renter_device: 'me',
    host: { online: true, pubkey: 'host', alias: 'A', address: { onion: 'a.onion' } },
  }] });
  const session = role.sessions.get('p');
  const read = [];
  session.on('state', () => read.push(session.message));
  await until('all three answers', () => read.length === 3);
  assert.deepEqual([read, toasts], [[DRIVE_WAIT, DRIVE_ENDED, DRIVE_ENDED], [DRIVE_ENDED]]);
});
