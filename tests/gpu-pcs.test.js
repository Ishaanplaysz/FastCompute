'use strict';
// "A friend's Ubuntu PC gets my graphics card": who may have it, how the host gets ready for it (engine/roles/gpu-pcs.js),
// what the hub and the Rent page are told, and that a PC without its card costs nothing. The Windows helper and the Ubuntu
// image are stand-ins, so Windows is never asked anything. The PC itself: tests/hcs-pc.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../engine/engine');
const { FakeMiniPC } = require('../engine/roles/fake-minipc');
const { HostRole } = require('../engine/roles/host');
const { RenterRole } = require('../engine/roles/renter');
const { newSshKey } = require('../engine/identity');
const legal = require('../engine/legal');
const { deepMerge } = require('../engine/profile');
const gpuService = require('../engine/vm/gpu-service');
const { appDataDir } = require('../engine/vm/paths');
const {
  HCS_GPU, VENUS_LAB, GPU_PC_BUSY, GPU_PC_UNAVAILABLE, GPU_PC_NO_CARD, GPU_PC_ENDED, GPU_PC_HUNG, graphicsLease, hostText,
} = require('../engine/roles/common');

const { BIOS_OFF } = gpuService;
const LIMIT = { timeout: 30_000 };
const FREE = { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 };

fs.mkdirSync(path.join(appDataDir(), 'test'), { recursive: true });
const base = fs.mkdtempSync(path.join(appDataDir(), 'test', 'gpu-pcs-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

async function until(what, ready) {
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`waited too long for: ${what}`);
}

test('the graphics card is for this friend\'s free rental only, whichever way that PC is reached', () => {
  const lease = (backend, address, change = () => {}) => {
    const pc = {
      rental_id: 'p', kind: 'minipc', purpose: 'minipc', edition: 'desktop', epoch: 2, state: 'active', pay_with: 'platform',
      spec: { ram_gb: 4 }, backup: false, prices: { ...FREE },
    };
    const binding = { backend, pc: 'p', epoch: 2, offer: 'pc', host: 'A', hostKey: 'host', renterKey: 'renter' };
    change(pc, binding);
    return graphicsLease(pc, binding, { online: true, pubkey: 'host', alias: 'A', address }, 'renter', 'pc', backend);
  };
  for (const address of [{ onion: 'a.onion' }, { p2p: ['203.0.113.5:4000'] }, { relay: 'r' }, { tcp: '192.168.1.5:3456' }]) {
    assert.equal(lease(HCS_GPU, address), true, JSON.stringify(address));
    assert.equal(lease(VENUS_LAB, address), false, 'the older trials stay on one PC');
  }
  assert.equal(lease(VENUS_LAB, { tcp: '127.0.0.1:3456' }), true);
  assert.equal(lease(HCS_GPU, {}), false);
  for (const change of [
    (pc, b) => { b.hostKey = 'other'; }, (pc, b) => { b.renterKey = 'other'; }, (pc, b) => { b.offer = 'other'; },
    (pc, b) => { b.pc = 'other'; }, (pc, b) => { b.epoch = 1; }, (pc) => { pc.prices.ram_gb_h = 1; }, (pc) => { pc.backup = true; },
    (pc) => { pc.state = 'ended'; }, (pc) => { pc.spec.ram_gb = 3; },
  ]) assert.equal(lease(HCS_GPU, { onion: 'a.onion' }, change), false, String(change));
});

// ---------------------------------------------------------------------------- the host

function makeHost() {
  const dir = fs.mkdtempSync(path.join(base, 'host-'));
  const offers = ['minipc', 'gpu'].map((kind) => ({ id: kind, kind, share_as: 'pc', friend_only: true, active: true, friend_name: 'Friend', prices: FREE }));
  const engine = {
    log() {}, emit() {}, syncNow() {}, config: { packaged: true }, identity: { device: { public: 'host' } }, sync: { offers },
    minipcNeedsWhpx: () => windows.needsWhpx,
    profile: {
      path: (...p) => path.join(dir, ...p),
      settings: { sharing: { gpu: { enabled: true, shareMode: 'friend' }, minipc: { enabled: true, shareMode: 'friend' } } },
    },
  };
  const windows = {
    running: false, current: true, asked: 0, answer: { ok: true }, worksAtOnce: false, needsWhpx: false, off: false, hcs: 'running',
  };
  const image = { ok: false, need: { ok: true }, made: [] };
  const start = () => {
    const host = new HostRole(engine);
    host.started = true;
    host.desktops.ubuntu2604 = { state: 'ready', progress: 100, text: '' };
    host.gpuPcs.service = {
      probe: async () => ({ ok: true, build: 26100, gpus: [{ name: 'Test Arc Graphics', linuxLibs: 3 }], lxss: 4, hcs: windows.hcs }),
      status: async () => ({ installed: windows.running, running: windows.running, current: windows.current }),
      usable: (p) => p.ok && p.gpus.some((g) => g.linuxLibs > 0),
      helperExe: () => 'fc-gpu-vm.exe',
      pipeName: (sid) => `FastCompute.Gpu.${sid}`,
      userSid: async () => 'S-1-5-21-1',
      virtualizationOff: async () => windows.off,
      install: async () => {
        windows.asked += 1;
        if (windows.answer.ok && (!windows.answer.restart || windows.worksAtOnce)) windows.running = true;
        return windows.answer;
      },
    };
    host.gpuPcs.image = {
      dir: () => 'image',
      ready: () => ({ ok: image.ok }),
      needs: async () => image.need,
      build: ({ onProgress }) => new Promise((resolve, reject) => {
        onProgress({ pct: 40 });
        image.made.push({
          done: () => { image.ok = true; resolve('image'); },
          failed: (text = 'C:\\Users\\Me: no internet') => reject(new Error(text)),
        });
      }),
    };
    return host;
  };
  return { start, windows, image, offers, file: path.join(dir, 'gpu-pc.json') };
}

const stateOf = (host) => host.gpuPcs.state().state;

test('host: one Yes from Windows, then the Ubuntu for it is made by itself, also after a restart of the PC', LIMIT, async () => {
  const h = makeHost();
  let host = h.start();
  assert.equal(stateOf(host), 'off', 'it looks first');
  await until('the check', () => stateOf(host) === 'setup');
  assert.deepEqual(host.gpuPcs.state(), { state: 'setup', percent: null, reason: null, cards: ['Test Arc Graphics'],
    windows: { state: 'setup', reason: null } });
  assert.equal(host.gpuPcMark(), 100);
  assert.equal(h.windows.asked, 0);

  h.windows.answer = { ok: false, reason: 'cancelled' };
  assert.deepEqual(await host.gpuPcs.setup(), { ok: false, cancelled: true });
  assert.deepEqual([stateOf(host), host.gpuPcs.state().reason], ['setup', null]);

  h.windows.answer = { ok: true, restart: true };
  assert.deepEqual(await host.gpuPcs.setup(), { ok: true, restart: true });
  assert.equal(stateOf(host), 'restart');
  assert.equal(h.image.made.length, 0);

  // Windows restarted: the helper runs now.
  const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  fs.writeFileSync(h.file, JSON.stringify({ ...saved, restart: saved.restart - 3_600_000 }));
  h.windows.running = true;
  host.gpuPcs.stop();
  host = h.start();
  await host.gpuPcs.look();
  await until('the image to be made', () => h.image.made.length === 1);
  assert.deepEqual([host.gpuPcs.state().state, host.gpuPcs.state().percent], ['building', 40]);
  assert.equal(host.gpuPcMark(), 100);
  h.image.made[0].done();
  await until('ready', () => stateOf(host) === 'ready');
  assert.equal(h.windows.asked, 2, 'Windows was not asked again');
  assert.equal(host.gpuPcMark(), 99);
  assert.deepEqual(await host.gpuPcs.settings(), { helper: { pipe: 'FastCompute.Gpu.S-1-5-21-1', exe: 'fc-gpu-vm.exe' }, image: 'image' });
});

test('host: Windows wants a restart but the helper works already, so nobody has to restart', LIMIT, async () => {
  const h = makeHost();
  Object.assign(h.windows, { answer: { ok: true, restart: true }, worksAtOnce: true });
  const host = h.start();
  await host.gpuPcs.look();
  const shown = [stateOf(host)];
  host.on('changed', () => { if (shown.at(-1) !== stateOf(host)) shown.push(stateOf(host)); });
  assert.deepEqual(await host.gpuPcs.setup(), { ok: true });
  await until('the image to be made', () => h.image.made.length === 1);
  await host.gpuPcs.look();
  h.image.made[0].done();
  await until('ready', () => stateOf(host) === 'ready');
  assert.deepEqual(shown, ['setup', 'building', 'ready']);
  assert.deepEqual([h.windows.asked, h.image.made.length], [1, 1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file, 'utf8')), { wanted: true, restart: null });
});

for (const [why, more] of [
  ['the helper does not run yet', {}],
  ['sharing this PC needs it', { worksAtOnce: true, needsWhpx: true }],
  ['a part of Windows is still missing', { worksAtOnce: true, hcs: 'missing' }],
]) {
  test(`host: a restart that is really needed (${why}) is asked for until everything works`, LIMIT, async () => {
    const h = makeHost();
    Object.assign(h.windows, { answer: { ok: true, restart: true }, ...more });
    let host = h.start();
    assert.deepEqual(await host.gpuPcs.setup(), { ok: true, restart: true });
    await host.gpuPcs.look();
    assert.equal(stateOf(host), 'restart');
    assert.deepEqual(await host.gpuPcs.setup(), { ok: true, restart: true });
    assert.equal(h.image.made.length, 0);

    // FastCompute is opened again without a restart of Windows, and now everything works.
    Object.assign(h.windows, { running: true, needsWhpx: false, hcs: 'running' });
    host.gpuPcs.stop();
    host = h.start();
    await host.gpuPcs.look();
    assert.equal(stateOf(host), 'building');
    await until('the image to be made', () => h.image.made.length === 1);
    h.image.made[0].done();
    await until('ready', () => stateOf(host) === 'ready');
    assert.equal(h.windows.asked, 1, 'Windows was not asked again');
    assert.equal(JSON.parse(fs.readFileSync(h.file, 'utf8')).restart, null);
  });
}

test('host: a part of Windows was switched off again, so the button is back instead of "Update Windows"', LIMIT, async () => {
  const h = makeHost();
  fs.writeFileSync(h.file, JSON.stringify({ wanted: true, restart: null }));
  Object.assign(h.windows, { running: true, hcs: 'missing', answer: { ok: true, restart: true } });
  const host = h.start();
  await host.gpuPcs.look();
  assert.deepEqual([stateOf(host), host.gpuPcs.state().reason, h.image.made.length, h.windows.asked], ['setup', null, 0, 0]);
  assert.deepEqual(await host.gpuPcs.setup(), { ok: true, restart: true });
  assert.deepEqual([stateOf(host), h.windows.asked], ['restart', 1]);
});

test('host: a failed try says why in plain words, and trying again does not ask Windows again', LIMIT, async () => {
  const h = makeHost();
  h.windows.running = true;
  const host = h.start();
  await host.gpuPcs.look();
  assert.equal(h.image.made.length, 0, 'nothing starts before the person asks for it');
  h.image.need = { ok: false, reason: 'disk', needGb: 45, freeGb: 12.5 };
  assert.deepEqual(await host.gpuPcs.setup(), { ok: true });
  await until('the reason', () => host.gpuPcs.state().reason);
  assert.match(host.gpuPcs.state().reason, /needs 45 GB, and 12\.5 GB is free/);

  h.image.need = { ok: true };
  await host.gpuPcs.setup();
  await until('the image to be made', () => h.image.made.length === 1);
  h.image.made[0].failed();
  await until('the reason', () => stateOf(host) === 'setup');
  assert.equal(host.gpuPcs.state().reason, 'Could not get the graphics card ready. Check your internet, then try again.');
  await host.gpuPcs.look();
  assert.equal(h.image.made.length, 1, 'it does not try over and over by itself');
  assert.equal(h.windows.asked, 0);
  await host.gpuPcs.setup();
  await until('the second try', () => h.image.made.length === 2);
  h.image.made[1].failed('C:\\Users\\Me\\step 40: the disk image is broken');
  await until('the reason', () => stateOf(host) === 'setup');
  assert.equal(host.gpuPcs.state().reason, "Getting the graphics card ready didn't work. Restart your PC, then try again.", 'not the internet');

  h.windows.current = false; // FastCompute was updated
  assert.equal((await host.gpuPcs.look(), stateOf(host)), 'setup');
});

test('host: the card is only called ready when the Ubuntu 26.04 that friends rent is ready too', LIMIT, async () => {
  const h = makeHost();
  h.windows.running = h.image.ok = true;
  const host = h.start();
  const again = [];
  host.ensureUbuntu = async (key) => { again.push(key); };
  let room = false;
  host.roomFor = () => room;
  await host.gpuPcs.look();
  const shown = (ubuntu) => {
    host.desktops.ubuntu2604 = ubuntu;
    const { state, percent, reason } = host.gpuPcs.state();
    return [state, percent, reason];
  };
  assert.deepEqual(shown({ state: 'idle', progress: 0, text: '' }), ['building', 0, null]);
  assert.deepEqual(shown({ state: 'building', progress: 37.5, text: '' }), ['building', 37, null]);
  assert.deepEqual(shown({ state: 'error', progress: 0, text: 'No internet.' }), ['setup', null, 'No internet.']);
  assert.deepEqual(await host.gpuPcs.setup(), { ok: false, error: 'No internet.' });
  room = true;
  assert.deepEqual(await host.gpuPcs.setup(), { ok: true });
  assert.deepEqual([again, h.windows.asked], [['ubuntu2604'], 0]);
  assert.deepEqual(shown({ state: 'unsupported', progress: 0, text: 'Not on this PC.' }), ['no', null, 'Not on this PC.']);
  assert.deepEqual(shown({ state: 'ready', progress: 100, text: '' }), ['ready', null, null]);
});

test('host: after Ubuntu 26.04 the card gets ready for 26.10 too, and friends can use 26.04 all the while', LIMIT, async () => {
  const h = makeHost();
  fs.writeFileSync(h.file, JSON.stringify({ wanted: true, restart: null }));
  h.windows.running = true;
  const host = h.start();
  const { gpuPcs } = host;
  const made = [];
  const finished = new Set();
  let mem = Infinity;
  Object.assign(host, { memRetryMs: 5, freeMem: () => mem });
  Object.assign(gpuPcs.image, {
    dir: (system) => `image of ${system}`,
    ready: (system) => ({ ok: finished.has(system) }),
    build: ({ system, signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      made.push({ system, signal, failed: () => reject(new Error('no internet')), done: () => { finished.add(system); resolve(); } });
    }),
  });
  const builds = (n) => until(`build ${n}`, () => made.length === n);
  const seen = () => [gpuPcs.state().state, gpuPcs.state().reason, host.gpuPcMark(), host.gpuPcMark('ubuntu2610')];
  const openAgain = () => {
    gpuPcs.stop();
    return gpuPcs.look();
  };

  await gpuPcs.look();
  await builds(1);
  assert.deepEqual([made[0].system, ...seen()], ['ubuntu2604', 'building', null, 100, 100]);
  mem = 5 * 1024 ** 3;
  made[0].done();
  await until('ready', () => stateOf(host) === 'ready');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(made.length, 1, 'nobody waits for 26.10, so it never takes the last memory');
  mem = Infinity;
  await builds(2);
  assert.deepEqual([made[1].system, ...seen()], ['ubuntu2610', 'ready', null, 99, 100]);

  made[1].failed();
  await until('the end', () => !gpuPcs.stopBuild);
  await gpuPcs.look();
  assert.deepEqual([made.length, ...seen()], [2, 'ready', null, 99, 100], 'a failed one changes nothing and is not tried over and over');
  await openAgain();
  await builds(3);
  made[2].done();
  await until('26.10', () => host.gpuPcMark('ubuntu2610') === 99);
  assert.deepEqual(seen(), ['ready', null, 99, 99]);
  assert.deepEqual([(await gpuPcs.settings()).image, (await gpuPcs.settings('ubuntu2610')).image], ['image of ubuntu2604', 'image of ubuntu2610']);

  // The 26.04 one breaks while 26.10 is being made: then 26.04 goes first.
  finished.delete('ubuntu2610');
  await openAgain();
  await builds(4);
  finished.delete('ubuntu2604');
  assert.deepEqual(await gpuPcs.setup(), { ok: true });
  await builds(5);
  assert.deepEqual([made[3].system, made[3].signal.aborted, made[4].system, stateOf(host)], ['ubuntu2610', true, 'ubuntu2604', 'building']);
  made[4].done();
  await builds(6);
  assert.deepEqual([made[5].system, stateOf(host)], ['ubuntu2610', 'ready']);
  gpuPcs.stop();
});

test('host: a graphics card that is busy or not shared with the same friend is not offered', LIMIT, async () => {
  const h = makeHost();
  h.windows.running = h.image.ok = true;
  const host = h.start();
  await host.gpuPcs.look();
  assert.equal(host.gpuPcMark(), 99);
  host.hosting = [{ rental_id: 'g', kind: 'gpu', state: 'active' }];
  assert.equal(host.gpuPcMark(), 98);
  host.hosting = [];
  h.offers[1].friend_name = 'Someone else';
  assert.deepEqual([stateOf(host), host.gpuPcMark()], ['off', 100]);
  assert.equal(host.gpuPcs.build().error, 'Share your PC and your graphics card with the same friend first.');
  assert.equal(h.windows.asked, 0);
});

for (const restart of [false, true]) {
  test(`host: while nothing is shared, Settings gets only Windows ready${restart ? ' (with a restart)' : ''}, and the rest follows by itself`, LIMIT, async () => {
    const h = makeHost();
    const offers = h.offers.splice(0);
    const seen = (host) => [stateOf(host), host.gpuPcs.state().windows];
    let host = h.start();
    assert.deepEqual(seen(host), ['off', null], 'it looks first');
    await until('the check', () => host.gpuPcs.state().windows);
    assert.deepEqual(seen(host), ['off', { state: 'setup', reason: null }]);

    h.windows.answer = { ok: false, reason: 'cancelled' };
    assert.deepEqual(await host.gpuPcs.setup(), { ok: false, cancelled: true });
    assert.deepEqual(seen(host), ['off', { state: 'setup', reason: null }]);

    h.windows.answer = { ok: true, restart };
    assert.deepEqual(await host.gpuPcs.setup(), restart ? { ok: true, restart } : { ok: true });
    assert.deepEqual(seen(host), ['off', { state: restart ? 'restart' : 'on', reason: null }]);
    const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
    assert.deepEqual([saved.wanted, saved.restart === null], [true, !restart]);
    if (restart) {
      fs.writeFileSync(h.file, JSON.stringify({ ...saved, restart: saved.restart - 3_600_000 }));
      h.windows.running = true;
      host.gpuPcs.stop();
      host = h.start();
      await host.gpuPcs.look();
      assert.deepEqual(seen(host), ['off', { state: 'on', reason: null }]);
    }
    assert.equal(h.image.made.length, 0, 'no Ubuntu for it before the card is shared with a friend');

    const shown = [];
    host.on('changed', () => shown.push(stateOf(host)));
    h.offers.push(...offers);
    assert.equal(stateOf(host), 'off', 'it looks again');
    await until('the image to be made', () => h.image.made.length === 1);
    h.image.made[0].done();
    await until('ready', () => stateOf(host) === 'ready');
    assert.deepEqual([shown.includes('setup'), h.windows.asked], [false, 2], 'the person is not asked again');
  });
}

test('host: open to everyone, an unsure safety check is asked again after a minute, and a clear one after ten', LIMIT, async () => {
  const host = makeHost().start();
  let asked = 0;
  let answer = null; // (nothing could be read)
  host.gpuPcs.service.strangerSafety = async () => { asked += 1; return answer; };
  host.gpuPcShared = () => 'all';
  const asksAfter = async (minutes) => {
    const before = asked;
    host.gpuPcs.safeAt -= minutes * 60_000;
    host.gpuPcs.state();
    await host.gpuPcs.checking;
    return asked > before;
  };
  assert.deepEqual([await asksAfter(0), await asksAfter(0.5), host.gpuPcs.unsafe], [true, false, true]);
  for (answer of [{ ok: false, problem: 'restart', text: 'Restart Windows first.' }, { ok: true, problem: null, text: null }]) {
    host.gpuPcs.safe = null;
    assert.deepEqual([await asksAfter(11), await asksAfter(2), await asksAfter(9)], [true, false, true], JSON.stringify(answer));
    assert.deepEqual([host.gpuPcs.safe, host.gpuPcs.unsafe], [answer, !answer.ok]);
  }
});

test('host: Windows is not set up while a friend uses the graphics card', LIMIT, async () => {
  const h = makeHost();
  const host = h.start();
  host.vms.set('p', { graphics: { backend: HCS_GPU } });
  assert.match((await host.gpuPcs.setup()).error, /in a rented PC right now/);
  assert.equal(h.windows.asked, 0);
});

test('host: with virtualization switched off in the BIOS it says so, and never asks for a restart that can not help', LIMIT, async () => {
  const h = makeHost();
  h.windows.off = true;
  let host = h.start();
  const seen = () => [stateOf(host), host.gpuPcs.state().reason, host.gpuPcs.state().windows];
  const told = ['setup', BIOS_OFF, { state: 'setup', reason: BIOS_OFF }];
  await host.gpuPcs.look();
  assert.deepEqual(seen(), ['setup', null, { state: 'setup', reason: null }], 'nobody asked for it yet');
  assert.deepEqual(await host.gpuPcs.setup(), { ok: false, error: BIOS_OFF });
  assert.deepEqual(seen(), told);
  assert.equal(h.windows.asked, 0, 'a Yes could not help');

  const started = Date.now() - os.uptime() * 1000;
  for (const restart of [started, started - 3_600_000]) {
    for (const running of [false, true]) {
      fs.writeFileSync(h.file, JSON.stringify({ wanted: true, restart }));
      Object.assign(h.windows, { running, needsWhpx: true });
      host.gpuPcs.stop();
      host = h.start();
      await host.gpuPcs.look();
      assert.deepEqual(seen(), told, `${restart === started ? 'before' : 'after'} the restart, helper ${running ? 'on' : 'off'}`);
      assert.deepEqual(await host.gpuPcs.setup(), { ok: false, error: BIOS_OFF });
    }
  }
  assert.deepEqual([h.windows.asked, h.image.made.length], [0, 0]);

  Object.assign(h.windows, { off: false, needsWhpx: false }); // the person switched it on there
  host.gpuPcs.stop();
  host = h.start();
  await host.gpuPcs.look();
  assert.equal(stateOf(host), 'building', 'it goes on by itself');
});

test('only a sure "off" counts as virtualization switched off in the BIOS', LIMIT, async () => {
  for (const [answer, off] of [
    [{ code: 0, out: 'off\r\n' }, true], [{ code: 0, out: '' }, false], [{ code: 1, out: 'off' }, false], [{ code: null, out: '' }, false],
  ]) {
    const ran = [];
    const service = gpuService.create({ run: async (file, args) => { ran.push([path.basename(file), args.at(-1)]); return { why: '', ...answer }; } });
    assert.equal(await service.virtualizationOff(), off, JSON.stringify(answer));
    assert.deepEqual([ran.length, ran[0][0]], [1, 'powershell.exe']);
    assert.match(ran[0][1], /HypervisorPresent -eq \$false/);
  }
});

test('host: Windows Home is set up like every other Windows, and never asked for Hyper-V', LIMIT, async () => {
  for (const edition of ['Core', 'CoreN', 'CoreSingleLanguage', 'CoreCountrySpecific']) {
    const h = makeHost();
    const host = h.start();
    const { probe } = host.gpuPcs.service;
    Object.assign(host.gpuPcs.service, { usable: gpuService.usable, probe: async () => ({ ...await probe(), edition, EditionID: edition }) });
    await host.gpuPcs.look();
    assert.deepEqual([stateOf(host), host.gpuPcs.state().windows], ['setup', { state: 'setup', reason: null }], edition);
    assert.deepEqual(await host.gpuPcs.setup(), { ok: true });
    assert.deepEqual([stateOf(host), h.windows.asked], ['building', 1], edition);
  }
  for (const file of ['engine/roles/gpu-pcs.js', 'engine/vm/gpu-service.js', 'scripts/gpu-vm-helper.cs']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), /EditionID|Microsoft-Hyper-V|gpu-pv-setup/, file);
  }
});

// This PC and its graphics card are open to everyone, and a stranger rents both. safe: what the safety check answers (null:
// there is none).
const PC_PRICE = { cpu_core_h: 500_000, ram_gb_h: 100_000, disk_gb_day: 10_000, net_gb: 0 };
const CARD_PRICE = { gpu_min: 800_000 };

async function openToAll({ everyone = true, hub = 17, cardForAll = true, safe = { ok: true } } = {}) {
  const h = makeHost();
  h.windows.running = h.image.ok = true;
  h.offers.splice(0, 2, ...[['minipc', PC_PRICE], ['gpu', CARD_PRICE]].map(([kind, prices]) => (
    { id: kind, kind, share_as: 'pc', friend_only: false, active: true, prices })));
  const host = h.start();
  const sent = [];
  const sharing = { gpu: { enabled: true, shareMode: 'paid' }, minipc: { enabled: true, shareMode: 'paid', cardForAll } };
  host.engine.profile.settings.sharing = sharing;
  Object.assign(host.engine, {
    user: {}, hubInfo: { hub }, gpuPcRules: { friends: true, everyone }, cardForAllOk: Engine.prototype.cardForAllOk,
    hub: { rpc: async (fn, args) => { sent.push([fn, args]); return {}; } },
  });
  if (safe) host.gpuPcs.service.strangerSafety = async () => safe;
  await host.gpuPcs.look();
  await host.gpuPcs.checkStrangers();
  const pc = {
    rental_id: 'p', kind: 'minipc', purpose: 'minipc', edition: 'desktop', epoch: 1, state: 'starting', role: 'main', pay_with: 'platform',
    offer_id: 'minipc', spec: { cores: 4, ram_gb: 4, disk_gb: 20 }, backup: false, prices: { ...PC_PRICE }, renter_pubkey: 'renter',
    main: { online: true, pubkey: 'host', alias: 'A', address: { onion: 'a.onion' } },
  };
  const card = { rental_id: 'c', kind: 'gpu', card_pc: 'p', epoch: 1, state: 'active', role: 'main', offer_id: 'gpu', prices: { ...CARD_PRICE }, renter_pubkey: 'renter' };
  const binding = { backend: HCS_GPU, pc: 'p', epoch: 1, offer: 'minipc', host: 'A', hostKey: 'host', renterKey: 'renter' };
  host.hosting = [pc, card];
  return { h, host, sent, sharing, pc, card, binding };
}

test('host: everyone can get the card only when its owner chose that, the hub is new enough, and it is safe', LIMIT, async () => {
  const seen = async (options) => {
    const { host } = await openToAll(options);
    host.hosting = [];
    return [host.gpuPcWho(), host.gpuPcMark(), stateOf(host), host.gpuPcs.state().reason];
  };
  assert.deepEqual(await seen(), ['all', 99, 'ready', null]);
  for (const no of [{ cardForAll: false }, { everyone: false }, { hub: 16 }]) {
    assert.deepEqual(await seen(no), [null, 100, 'off', null], JSON.stringify(no));
  }
  const text = 'Update Windows first, then you can lend your graphics card to everyone.';
  assert.deepEqual(await seen({ safe: { ok: false, problem: 'windows-old', text } }), [null, 100, 'no', text]);
  assert.deepEqual((await seen({ safe: null })).slice(0, 3), [null, 100, 'no'], 'no check is no yes');
});

test('host: a stranger\'s PC starts with the card only when the hub says that they rent the card for it, at the prices on offer', LIMIT, async () => {
  const sshKey = newSshKey('renter').public;
  const ask = async (change, options) => {
    const a = await openToAll(options);
    change?.(a);
    a.host.engine.freshSync = async () => a.host.onSync({ hosting: [...a.host.hosting] });
    const said = await a.host.authorize('renter', { kind: 'ssh', rental: 'p', epoch: 1, os: 'ubuntu2604', edition: 'desktop', sshKey, graphics: a.binding });
    return said === a.pc ? 'yes' : said;
  };
  assert.equal(await ask(), 'yes');
  for (const change of [
    ({ host }) => { host.hosting.pop(); }, ({ card }) => { card.card_pc = 'q'; }, ({ card }) => { delete card.card_pc; },
    ({ card }) => { card.renter_pubkey = 'other'; }, ({ card }) => { card.state = 'ended'; }, ({ card }) => { card.role = 'standby'; },
    ({ card }) => { card.prices.gpu_min = 0; }, ({ pc }) => { pc.prices.ram_gb_h = 0; }, ({ binding }) => { binding.renterKey = 'other'; },
    ({ h }) => { h.offers[1].friend_only = true; }, ({ h }) => { h.offers[0].active = false; },
    ({ sharing }) => { sharing.minipc.cardForAll = false; }, ({ sharing }) => { sharing.gpu.enabled = false; },
    ({ sharing }) => { sharing.minipc.requireApproval = true; },
    ({ host }) => { host.hosting.push({ rental_id: 'g', kind: 'gpu', state: 'active' }); },
    ({ host }) => { host.gpuPcs.service.strangerSafety = async () => ({ ok: false }); }, // (it is asked again each time)
  ]) assert.equal(await ask(change), 'graphics card unavailable', String(change));
  for (const no of [{ everyone: false }, { hub: 15 }]) assert.equal(await ask(null, no), 'graphics card unavailable', JSON.stringify(no));
});

test('host: a stranger\'s PC keeps the card at a new price and until its notice is over, but never without paying for it', LIMIT, async () => {
  const { h, host, sharing, pc, card, binding } = await openToAll();
  host.vms.set('p', { id: 'p', graphics: binding });
  const keeps = () => !!host.graphicsHostLease(pc, binding, HCS_GPU);
  h.offers[1].prices = { gpu_min: 900_000 };
  host.gpuPcs.safe = { ok: false };
  assert.equal(keeps(), true);
  sharing.minipc.cardForAll = false;
  assert.equal(keeps(), false);
  pc.quit_at = new Date(Date.now() + 3_600_000).toISOString();
  assert.equal(keeps(), true, 'its renter was told, and has this long');
  card.state = 'ended';
  assert.equal(keeps(), false);
});

test('host: a stranger\'s PC and its card count from when the renter saw the card work, and it stops when only the card ends', LIMIT, async () => {
  const { host, sent, pc, card, binding } = await openToAll();
  const e = {
    id: 'p', epoch: 1, os: 'ubuntu2604', image: 'ubuntu2604', edition: null, graphics: binding, state: 'running', cardPaid: false,
    upAt: Date.now() - 60_000, cpuMark: 0, vm: { stats: async () => ({ cpuSeconds: 30, ramGb: 2, diskGb: 5 }) },
  };
  const minuteAgo = () => { e.cardAt = e.markAt = Date.now() - 60_000; };
  const reported = () => sent.splice(0).map(([fn, { p_rental: id, p_usage: u }]) => [fn, id, Math.round(u.gpu_s ?? u.run_s), u.cpu_core_s]);
  host.vms.set('p', e);
  host.cleanedOrphans = true;
  host.stopVm = (x) => { x.stopping = true; };

  minuteAgo();
  await host.reportCards();
  assert.deepEqual(reported(), [], 'the renter has not seen it work yet');
  minuteAgo();
  pc.renter_ready = true;
  await host.reportCards();
  assert.deepEqual(reported(), [['report_usage', 'c', 60, undefined], ['report_usage', 'p', 60, 0]]);
  host.onSync({ hosting: [pc, card] });
  assert.equal(e.stopping, undefined);

  minuteAgo();
  host.onSync({ hosting: [pc, { ...card, state: 'ended' }] });
  assert.deepEqual([e.stopping, e.text], [true, GPU_PC_UNAVAILABLE]);
  await until('the last minute of both', () => sent.length === 2);
  assert.deepEqual(reported().map((r) => r.slice(0, 3)).sort(), [['report_usage', 'c', 60], ['report_usage', 'p', 60]]);

  // An app that never says that the card works doesn't get it for free.
  Object.assign(e, { stopping: undefined, state: 'running', cardPaid: false, upAt: Date.now() - 331_000 });
  delete pc.renter_ready;
  host.hosting = [pc, card];
  minuteAgo();
  await host.reportCards();
  assert.deepEqual(reported().map((r) => r.slice(0, 3)), [['report_usage', 'c', 60], ['report_usage', 'p', 60]]);
});

// ---------------------------------------------------------------------------- the offers at the hub (engine/engine.js)

// This PC shares its graphics card, on a bad line to the hub: a request counts when it arrives, and the newest is first.
function makeSharer() {
  const s = { sent: [], line: [], offers: {}, friends: {}, refuse: () => null };
  s.engine = Object.assign(Object.create(Engine.prototype), {
    user: {}, identity: { deviceId: 'mine' }, hubInfo: { hub: 17, free_sharing: true, host_controls: true },
    config: { packaged: false, multiAdapter: true }, machine: { accel: 'whpx', gpuSupported: true },
    profile: {
      settings: { sharing: { minipc: {}, storage: {}, gpu: { enabled: true, shareMode: 'friend' } } },
      updateSettings(patch) { this.settings = deepMerge(this.settings, patch); },
    },
    sync: { offers: [] }, publishedOffers: new Set(), gettingReady: new Map(), log() {}, emitState() {}, syncNow() {}, state: () => ({}),
    hub: {
      mode: 'local', url: 'ws://127.0.0.1:1',
      rpc: (fn, args) => new Promise((resolve, reject) => {
        const name = args.p_cap.gpu_unit || args.p_kind;
        s.sent.push(`${args.p_device} ${name}`);
        s.line.push(() => {
          const error = s.refuse(name, args.p_active);
          if (error) return reject(error);
          s.offers[name] = args.p_active;
          if (args.p_friend_name) s.friends[name] = args.p_friend_name;
          else if (args.p_share_mode !== 'friend') delete s.friends[name]; // (setup.sql does the same, also for a share that is off)
          resolve({ id: name, active: args.p_active, gpu_unit: args.p_cap.gpu_unit, friend_only: args.p_share_mode === 'friend' });
        });
      }),
    },
  });
  s.host = s.engine.hostRole = Object.assign(new HostRole(s.engine), { address: {}, gpu: {}, baseImage: { state: 'ready' } });
  // Lets requests arrive until all these calls are over, and says how each one went.
  s.settle = async (...calls) => {
    let went = null;
    Promise.allSettled(calls).then((all) => { went = all.map((c) => c.reason?.message ?? 'ok'); });
    for (let i = 0; i < 500 && !went; i++) {
      s.line.pop()?.();
      await new Promise(setImmediate);
    }
    assert.ok(went, 'no call waits forever');
    return went;
  };
  return s;
}

const inPc = (s, on) => {
  if (on) s.host.vms.set('p', { graphics: { backend: HCS_GPU } });
  else s.host.vms.delete('p');
  return s.engine.publishOffers();
};
const shareSecond = (s, on) => {
  s.host.extraAdapters.get('second').ready = on;
  return s.engine.publishOffers('second');
};
for (const [what, change, now, offers] of [
  ['a PC takes the graphics card', inPc, true, { gpu: false, second: false }],
  ['the PC with the graphics card stops', inPc, false, { gpu: true, second: true }],
  ['a second card is taken back', shareSecond, false, { gpu: true, second: false }],
  ['a second card is shared again', shareSecond, true, { gpu: true, second: true }],
]) {
  test(`host: the hub keeps the newest state when ${what}, however late an older request arrives`, LIMIT, async () => {
    const s = makeSharer();
    s.host.extraAdapters.set('second', { name: 'Second card', ready: true });
    await s.settle(s.engine.publishOffers());
    await s.settle(change(s, !now), change(s, now));
    assert.deepEqual(s.offers, offers);
  });
}

test('host: calls made during a run share one more run, and each hears how its own share went', LIMIT, async () => {
  const s = makeSharer();
  for (const card of ['b', 'c']) s.host.extraAdapters.set(card, { name: card, ready: true });
  const all = undefined;
  const run = async (calls, refused, time) => {
    const times = (name) => s.sent.filter((x) => x === `mine ${name}`).length;
    s.refuse = (name) => (name === refused && times(name) === time ? new Error('refused') : null);
    const went = await s.settle(...calls.map((card) => s.engine.publishOffers(card)));
    return [went.join(' '), s.sent.splice(0).map((x) => x.split(' ')[1]).sort().join(' ')];
  };
  assert.deepEqual(await run([all, all, all]), ['ok ok ok', 'b b c c gpu gpu']);
  assert.deepEqual(await run([all, all, all], 'gpu', 1), ['refused ok ok', 'b b c c gpu gpu']);
  assert.deepEqual(await run([all, all, all], 'gpu', 2), ['ok refused refused', 'b b c c gpu gpu']);
  assert.deepEqual(await run(['b', 'c', 'b']), ['ok ok ok', 'b b c'], 'only the cards that were asked for');
  assert.deepEqual(await run(['b', 'b', 'c', all], 'b', 2), ['ok refused ok refused', 'b b c gpu']);

  // Saved hours that make no sense hold back the PC share, not a card that is sent together with it.
  Object.assign(s.engine.profile.settings.sharing.minipc, { enabled: true, dailyWindow: { start: '', end: '' } });
  const hours = 'Pick different start and end times for new rentals.';
  assert.deepEqual(await run(['b', 'c', all]), [`ok ok ${hours}`, 'b b c gpu']);
});

test('host: an offer that waits while I sign out is not sent for the next account', LIMIT, async () => {
  for (const next of [null, { deviceId: 'theirs' }]) {
    const s = makeSharer();
    const calls = [s.engine.publishOffers(), s.engine.publishOffers()];
    Object.assign(s.engine, { identity: next, user: next });
    await s.settle(...calls);
    assert.deepEqual(s.sent, ['mine gpu']);
    await s.settle(s.engine.publishOffers());
    assert.deepEqual(s.sent, next ? ['mine gpu', 'theirs gpu'] : ['mine gpu']);
  }
  // Signing out takes the shares back and forgets the account in the same moment.
  const s = makeSharer();
  const last = s.engine.publishOffers();
  Object.assign(s.engine, { identity: null, user: null });
  assert.deepEqual(s.sent, ['mine gpu']);
  await s.settle(last);
});

test('host: the hub remembers the friend I pick while older updates are on their way, and I hear it when it says no', LIMIT, async () => {
  const pick = (s, friendName) => s.engine.updateSharing({ kind: 'gpu', shareMode: 'friend', friendName });
  const publish = (s) => s.engine.publishOffers();
  for (const calls of [[publish, pick, publish], [publish, publish, pick]]) {
    const s = makeSharer();
    s.engine.profile.settings.sharing.gpu.shareMode = 'paid';
    await s.settle(publish(s));
    s.engine.profile.settings.sharing.gpu.enabled = false;
    assert.deepEqual(await s.settle(...calls.map((call) => call(s, 'Kai_1'))), ['ok', 'ok', 'ok']);
    assert.deepEqual([s.friends, s.offers], [{ gpu: 'Kai_1' }, { gpu: false }]);
    assert.equal(s.engine.profile.settings.sharing.gpu.shareMode, 'friend');

    s.refuse = () => new Error('Choose another FastCompute username.');
    assert.deepEqual(await s.settle(pick(s, 'Nobody_1')), ['Choose another FastCompute username.']);
    s.refuse = () => null;
    assert.deepEqual([await s.settle(publish(s)), s.friends], [['ok'], { gpu: 'Kai_1' }]);
  }
});

for (const [when, change] of [
  ['before its first offer', (s) => {
    s.engine.hubInfo = null;
    s.engine.hub.info = async () => ({ hub: 17, free_sharing: true, active_min: '999.0.0' });
  }],
  ['from a refused offer', (s) => {
    s.refuse = (name, on) => (on ? Object.assign(new Error('Too old.'), { tooOldToRentShare: true }) : null);
  }],
]) {
  test(`host: a run that learns ${when} that this app is too old to share closes the offer, and still ends`, LIMIT, async () => {
    const s = makeSharer();
    await s.settle(s.engine.publishOffers());
    assert.deepEqual(s.offers, { gpu: true });
    change(s);
    await s.settle(s.engine.publishOffers());
    await until('the offer to close', () => {
      s.line.pop()?.();
      return s.offers.gpu === false;
    });
  });
}

// This PC and its card are shared with everyone: who may have the card in a rented PC is a choice of its own.
test('host: everyone can get my graphics card only when that is safe here, and strangers hear it an hour before I take it back', LIMIT, async () => {
  const s = makeSharer();
  const { rpc } = s.engine.hub;
  const told = [];
  let safe = { ok: false, text: 'Update Windows first, then you can lend your graphics card to everyone.' };
  let offline = false;
  s.host.gpuPcs.service = { ...s.host.gpuPcs.service, strangerSafety: async () => safe };
  Object.assign(s.engine, { machine: { cores: 8, ramGb: 16, diskFreeGb: 100, accel: 'whpx', gpuSupported: true }, freshSync: async () => {} });
  s.engine.hub.rpc = async (fn, args) => {
    if (fn === 'upsert_offer') return rpc(fn, args);
    if (offline) throw new Error('No connection to the hub.');
    told.push([fn, args.p_rental, args.p_minutes]);
  };
  s.engine.profile.updateSettings({ sharing: {
    minipc: { enabled: true, shareMode: 'paid', cardForAll: false, cores: 2, ramGb: 4, diskGb: 10, slots: 1, prices: {} }, gpu: { shareMode: 'paid', prices: {} },
  } });
  const choose = async (cardForAll) => {
    const [said] = await s.settle(s.engine.updateSharing({ kind: 'minipc', cardForAll }));
    return [said, s.engine.profile.settings.sharing.minipc.cardForAll];
  };

  s.engine.gpuPcRules = { friends: true, everyone: false };
  assert.deepEqual(await choose(true), ['Only a friend can use your graphics card in this version.', false]);
  s.engine.gpuPcRules = { friends: true, everyone: true };
  s.engine.hubInfo.hub = 15;
  assert.deepEqual(await choose(true), ['This works after the next online update.', false]);
  s.engine.hubInfo.hub = 17;
  assert.deepEqual(await choose(true), [safe.text, false]);
  safe = { ok: true };
  assert.deepEqual(await choose(true), ['ok', true]);

  const row = { role: 'main', state: 'active', renter_pubkey: 'r' };
  s.host.hosting = [{ ...row, rental_id: 'p', kind: 'minipc', offer_id: 'x' }, { ...row, rental_id: 'c', kind: 'gpu', card_pc: 'p' }];
  offline = true;
  const [failed, still] = await choose(false);
  assert.match(failed, /^Could not tell everyone who uses it, so nothing changed\./);
  assert.deepEqual([still, told], [true, []]);
  offline = false;
  assert.deepEqual([await choose(false), told], [['ok', false], [['host_give_notice', 'p', 60]]]);
});

// ---------------------------------------------------------------------------- the renter

test('the Rent page is told on every PC offer whether the graphics card can go into it', LIMIT, async () => {
  const row = (offer_id, more) => ({ offer_id, kind: 'minipc', share_as: 'pc', host: 'A', online: true, free: true, friend_only: true, prices: FREE, ...more });
  const pct = (n, state = 'ready', newer = 100) => ({ desktops: { ubuntu2604: { state, pct: n }, ubuntu2610: { state: 'ready', pct: newer } } });
  const rows = [row('yes', pct(99)), row('busy', pct(98)), row('old', pct(100)), row('making', pct(99, 'building')), row('none'),
    row('both', pct(99, 'ready', 99)), row('only 26.10', pct(100, 'ready', 99)),
    row('paid', { ...pct(99), free: false }), row('everyone', { ...pct(99), friend_only: false })];
  const engine = Object.assign(Object.create(Engine.prototype), {
    user: {}, identity: { deviceId: 'me' }, hubInfo: { hub: 17, free_sharing: true }, config: {}, transportMode: 'tor', log() {},
    hub: { rpc: async () => rows },
  });
  const offers = await engine.marketList({ kind: 'minipc' });
  assert.deepEqual(Object.fromEntries(offers.map((o) => [o.offerId, o.cardInPc])),
    { yes: 'ready', busy: 'busy', old: null, making: null, none: null, both: 'ready', 'only 26.10': 'ready', paid: null, everyone: null });
  const systems = (id) => offers.find((o) => o.offerId === id).cardSystems;
  assert.deepEqual(['yes', 'old', 'both', 'only 26.10'].map(systems), [['ubuntu2604'], [], ['ubuntu2604', 'ubuntu2610'], ['ubuntu2610']]);

  // A public PC has it only when this version lends it to everyone, with the price of that PC's own card (hub v17).
  engine.gpuPcRules = { friends: true, everyone: true };
  const card = { offer: 'card', prices: CARD_PRICE };
  const open = { free: false, friend_only: false };
  rows.splice(0, rows.length, row('friend', { ...pct(99), card }), row('open', { ...pct(99), ...open, card }), row('open and busy', { ...pct(98), ...open }),
    row('no card', { ...pct(99), ...open }), row('asks first', { ...pct(99), ...open, card, require_approval: true }));
  assert.deepEqual(Object.fromEntries((await engine.marketList({ kind: 'minipc' })).map((o) => [o.offerId, [o.cardInPc, o.cardHour]])), {
    friend: ['ready', 0], open: ['ready', 48], 'open and busy': ['busy', null], 'no card': [null, null], 'asks first': [null, null],
  });
});

function makeRenter(t, saved = {}) {
  const pc = {
    rental_id: 'p', kind: 'minipc', purpose: 'minipc', epoch: 2, state: 'starting', pay_with: 'platform', prices: FREE,
    spec: { cores: 4, ram_gb: 4, disk_gb: 20 }, edition: 'desktop', backup: false, has_standby: false, backup_charging: false,
    renter_device: 'me', offer_id: 'pc', host: { online: true, pubkey: 'host', alias: 'A', address: { onion: 'a.onion' } },
  };
  const graphics = { backend: HCS_GPU, pc: 'p', epoch: 2, offer: 'pc', host: 'A', hostKey: 'host', renterKey: 'renter' };
  const secrets = new Map([['rental-p', { os: 'ubuntu2604', edition: 'desktop', graphics, started: false, ...saved }]]);
  const renting = [pc];
  const sent = [];
  const ended = [];
  const toasts = [];
  const engine = Object.assign(new EventEmitter(), {
    config: { packaged: true }, transportMode: 'tor', log() {}, syncNow() {}, toast: (kind, text) => toasts.push(text),
    identity: { deviceId: 'me', device: { public: 'renter' }, renterSsh: newSshKey('renter') },
    profile: { // (copies: only what was really saved counts)
      readSecret: (name, none) => structuredClone(secrets.get(name) ?? none),
      writeSecret: (name, rec) => secrets.set(name, structuredClone(rec)),
    },
    hub: { rpc: async (fn, args) => { sent.push([fn, args]); return {}; } },
    freshSync: async () => { await null; r.role.onSync({ renting }); }, // (never at once, like the real one)
    endRental: async ({ rentalId }) => { ended.push(rentalId); },
  });
  const role = new RenterRole(engine);
  role.started = true;
  const r = { role, pc, renting, sent, ended, toasts, engine, secrets, tries: 0 };
  t.after(() => r.role.stop());
  return r;
}

// (the live hub is an older one until its update)
test('renter: with a hub from before v17 only a friend\'s PC has a card for me, and I rent it for free, with no card to pay for', LIMIT, async (t) => {
  const r = makeRenter(t);
  r.secrets.clear();
  const row = (offer_id, more) => ({
    offer_id, kind: 'minipc', share_as: 'pc', host: 'A', online: true, available: r.pc.spec, desktops: { ubuntu2604: { state: 'ready', pct: 99 } }, ...more });
  const rows = [row('pc', { free: true, friend_only: true, prices: FREE }), row('open', { free: false, friend_only: false, prices: PC_PRICE })];
  const asked = [];
  const engine = Object.assign(Object.create(Engine.prototype), r.engine, {
    user: {}, hubInfo: { hub: 15, free_sharing: true }, gpuPcRules: { friends: true, everyone: true }, renterRole: r.role, creatingPCs: 0,
    hub: { rpc: async (fn, args) => { asked.push([fn, args]); return fn === 'list_offers' ? rows : r.pc; } },
  });
  const offers = await engine.marketList({ kind: 'minipc' });
  assert.deepEqual(offers.map((o) => [o.offerId, o.cardInPc, o.cardSystems, o.cardHour]), [['pc', 'ready', ['ubuntu2604'], 0], ['open', null, [], null]]);

  const { rulesVersion } = legal.load();
  const rentPc = (offerId, more) => engine.rentMiniPC({
    offerId, cores: 4, ramGb: 4, diskGb: 20, backup: false, os: 'ubuntu2604', edition: 'desktop', graphics: HCS_GPU, agreeRules: rulesVersion, expectedApproval: false, ...more });
  asked.length = 0;
  await assert.rejects(rentPc('open', { expectedFriendOnly: false, expectedCardHour: 48 }), /can't give you its graphics card/);
  assert.deepEqual(asked, []);
  assert.deepEqual(await rentPc('pc', { expectedFriendOnly: true }), { rentalId: 'p', state: 'starting' });
  assert.deepEqual(asked.slice(1), [['create_rental', {
    p_offer: 'pc', p_renter_device: 'me', p_backup: false, p_pay_with: 'platform', p_purpose: 'minipc', p_agreed_rules: rulesVersion, p_edition: 'desktop',
    p_spec: { cores: 4, ram_gb: 4, disk_gb: 20, expected_friend_only: true, expected_approval: false }, p_expected_prices: FREE,
  }]]);
  assert.deepEqual(Object.keys(r.secrets.get('rental-p')), ['os', 'edition', 'graphics']);
});

test('renter: a PC that can not get its graphics card ends before its first start, and costs nothing', LIMIT, async (t) => {
  for (const [name, answer] of [
    ['the card is in use', () => { throw new Error(GPU_PC_BUSY); }],
    ['the host is not set up', () => { throw new Error(GPU_PC_UNAVAILABLE); }],
    ['the host starts it without saying the card is in it', () => ({ status: { ok: true }, destroy() {} })],
  ]) {
    const r = makeRenter(t);
    r.role.openTunnel = async () => answer();
    r.role.onSync({ renting: [r.pc] });
    await until(name, () => r.toasts.length);
    assert.deepEqual([r.ended, r.toasts], [['p'], [GPU_PC_ENDED]], name);
    assert.equal(r.role.sessions.get('p').state, 'error');
  }
});

test('renter: a slow start or a bad connection ends nothing, and neither does a missing card once files are in it', LIMIT, async (t) => {
  const waits = async (r, answer) => {
    r.role.openTunnel = async () => {
      r.tries += 1;
      throw answer();
    };
    r.role.onSync({ renting: [r.pc] });
    await until('a second try', () => r.tries > 1);
    assert.deepEqual([r.ended, r.toasts], [[], []]);
  };
  await Promise.all([
    waits(makeRenter(t), () => Object.assign(new Error('Starting the mini-PC…'), { retry: true })),
    waits(makeRenter(t), () => new Error('Connection lost')),
    waits(makeRenter(t, { started: true }), () => new Error(GPU_PC_UNAVAILABLE)),
    waits(makeRenter(t, { started: true, cardWorked: false }), () => new Error(GPU_PC_BUSY)),
    waits(makeRenter(t, { graphics: undefined }), () => new Error(GPU_PC_NO_CARD)), // (a normal PC)
  ]);
});

test('renter: a PC that its host turned off for good says why, is not asked for again and again, and keeps its files', LIMIT, async (t) => {
  const r = makeRenter(t, { started: true });
  r.role.openTunnel = async () => {
    r.tries += 1;
    throw new Error(hostText(GPU_PC_HUNG)); // (what common.js makes of the host's answer)
  };
  r.role.onSync({ renting: [r.pc] });
  const session = r.role.sessions.get('p');
  await until('the reason', () => session.state === 'error');
  assert.equal(session.message, GPU_PC_HUNG);
  assert.deepEqual([r.tries, r.ended], [1, []]);

  // The way back to the files: opened again, the app asks for the same PC again.
  await r.role.stop();
  r.role.started = true;
  r.role.onSync({ renting: [r.pc] });
  await until('the next try', () => r.tries === 2);
});

// What a PC's Ubuntu says about the card when the app looks for it, or what goes wrong just then.
const say = (text, code = 0) => (ch) => {
  if (text) ch.write(text);
  if (code !== null) ch.exit(code);
  ch.end();
};
const YES = say('{"state":"ready"}');
const NO = say('{"state":"failed","reason":"no /dev/dxg"}');
const NOTHING_THERE = say('', 1);
const SILENT = () => {};
const LINE_DROPS = (ch, r) => r.line.destroy();
const APP_CLOSES = (ch, r) => r.open();

// Connects to a pretend PC for real. Every connection plays the next step (the last one stays); an Error is its host's No.
// The app's own waiting takes no time, and patience is how long it waits for one answer.
// cards: the rentals of its graphics card, book: how the app rents one (engine.bookCard).
async function connect(t, steps, { saved, patience, prices = FREE, cards = [], book } = {}) {
  const r = Object.assign(makeRenter(t, { internetOff: true, ...saved }), { patience, story: [] });
  r.pc.prices = prices;
  r.renting.push(...cards);
  r.engine.bookCard = (...args) => book(r, ...args);
  const wait = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => wait(fn, { 2000: 0, 3000: 0, 15000: r.patience }[ms] ?? ms, ...args));
  const guest = new FakeMiniPC({ id: 'p', renterKey: r.engine.identity.renterSsh.public });
  const left = [...steps];
  let step = null;
  const played = () => {
    if (r.story.at(-1) !== step) r.story.push(step);
  };
  const exec = guest.exec.bind(guest);
  guest.exec = (ch, command) => {
    if (!command.includes('/run/fc-gpu.json')) return exec(ch, command);
    ch.on('end', () => {
      played();
      step(ch, r);
    }).resume();
  };
  await guest.start();
  t.after(() => guest.stop());
  const openTunnel = async (_, purpose) => {
    step = left.length > 1 ? left.shift() : left[0];
    if (step instanceof Error) {
      played();
      throw step;
    }
    r.line = net.connect(guest.sshPort, '127.0.0.1');
    await once(r.line, 'connect');
    return Object.assign(r.line, { via: 'tor', status: { ok: true, graphics: purpose.graphics, gpu: { name: 'Test Arc Graphics' } } });
  };
  r.engine.endRental = async () => { r.story.push('ended'); };
  // The app opens (again) and knows only what was saved.
  r.open = () => {
    r.role.stop();
    r.role = Object.assign(new RenterRole(r.engine), { started: true, openTunnel });
    r.role.onSync({ renting: r.renting });
  };
  r.open();
  r.says = () => {
    const { state, message } = r.role.rentalsState(r.renting)[0];
    return `${state}: ${message}`;
  };
  return r;
}

const ENDED = `error: ${GPU_PC_ENDED}`;
const STOPPED = 'active: The graphics card stopped working. Save your files, then restart this PC.';
const UNSURE = 'active: The graphics card could not be checked. Save your files, then restart this PC.';

for (const [when, ...steps] of [
  ['at the first look', NO],
  ['also when the line dropped during the first look', LINE_DROPS, NO],
  ['also when the app was closed during the first look', APP_CLOSES, NO],
  ['also when its Ubuntu knows nothing of a card', LINE_DROPS, NOTHING_THERE],
  ['also when its host says so later', LINE_DROPS, new Error(GPU_PC_NO_CARD)],
]) {
  test(`renter: a PC without its graphics card ends by itself and costs nothing, ${when}`, LIMIT, async (t) => {
    const r = await connect(t, steps);
    await until('the end', () => r.toasts.length);
    assert.deepEqual([r.story, r.toasts, r.says()], [[...steps, 'ended'], [GPU_PC_ENDED], ENDED]);
  });
}

for (const [what, answer, patience] of [
  ['gives no answer in time', SILENT, 20],
  ['stops in the middle of its answer', say('{"state":"fai', null)],
  ['says something that is no report', say('{}')],
  ['is still busy with the card', say('{"state":"mounting"}')],
  ['has the device but no report', say('')],
]) {
  test(`renter: a PC that ${what} is not ended for that, and is asked again at the next connection`, LIMIT, async (t) => {
    const r = await connect(t, [answer, NO], { patience });
    await until('the message', () => r.says() === UNSURE);
    assert.deepEqual([r.story, r.toasts], [[answer], []]);
    r.patience = undefined;
    r.line.destroy();
    await until('the end', () => r.toasts.length);
    assert.deepEqual([r.story, r.says()], [[answer, NO, 'ended'], ENDED]);
  });
}

test('renter: a PC without its card that could not be ended (no internet) is ended at the next connection', LIMIT, async (t) => {
  const r = await connect(t, [NO]);
  const { endRental } = r.engine;
  r.engine.endRental = async () => {
    r.engine.endRental = endRental;
    r.line.destroy();
    throw new Error('No connection to the hub.');
  };
  await until('the end', () => r.toasts.length);
  assert.deepEqual([r.story, r.says()], [[NO, 'ended'], ENDED]);
});

test('renter: once the card has worked, a PC that loses it stays, also after the app was closed or updated', LIMIT, async (t) => {
  const r = await connect(t, [LINE_DROPS, YES, NO]);
  await until('the good answer to be saved', () => r.secrets.get('rental-p').cardWorked);
  assert.equal(r.says(), 'active: Graphics card: Test Arc Graphics');
  r.open();
  await until('the message', () => r.says() === STOPPED);
  assert.deepEqual([r.story, r.toasts], [[LINE_DROPS, YES, NO], []]);

  const older = await connect(t, [NO], { saved: { started: true } }); // (from before this app kept cardWorked)
  await until('the message', () => older.says() === STOPPED);
  assert.deepEqual([older.story, older.toasts], [[NO], []]);
});

// The PC of someone who is not a friend: I pay for its card too, which is a rental of its own (hub v17 card_pc).
const PAID = { offer: 'card', prices: CARD_PRICE };
const cardRental = (more) => ({ rental_id: 'c', kind: 'gpu', card_pc: 'p', state: 'active', created_at: '2026-12-29T10:00:00Z', ...more });
const paid = (t, steps, { cards = [cardRental()], book, ...saved } = {}) => connect(t, steps, { saved: { card: PAID, ...saved }, prices: PC_PRICE, cards, book });
const running = (r) => until('the PC', () => r.says() === 'active: Graphics card: Test Arc Graphics');

test('renter: a card that I pay for counts from when it worked here, for as long as I had the PC, and a PC where it never does costs nothing', LIMIT, async (t) => {
  const r = await paid(t, [(ch, x) => {
    x.before = x.sent.length;
    YES(ch);
  }, YES]);
  await until('the good answer', () => r.sent.length);
  assert.deepEqual([r.before, r.sent], [0, [['rental_ready', { p_rental: 'p', p_epoch: 2 }]]]);
  r.role.sessions.get('p').cardAt -= 60_000;
  r.line.destroy();
  await until('the time I had it', () => r.sent.length > 1);
  const [fn, { p_rental: id, p_gpu_s: seconds }] = r.sent[1];
  assert.deepEqual([fn, id], ['report_gpu_use', 'c']);
  assert.ok(seconds >= 60 && seconds < 75, `${seconds} seconds`);

  const never = await paid(t, [say('{"state":"mounting"}')]); // (a friend's PC, which is free, may stay)
  await until('the end', () => never.toasts.length);
  assert.deepEqual([never.toasts, never.says(), never.sent], [[GPU_PC_ENDED], ENDED, []]);
});

test('renter: when only the card that I pay for was ended, the PC is off, says why in one line, and rents no new card', LIMIT, async (t) => {
  for (const [end_reason, why] of [['moderator_stopped', /^error: A moderator ended the graphics card/], ['renter_stopped', /^error: You stopped the graphics card/]]) {
    let booked = 0;
    const r = await paid(t, [YES], { started: true, cardWorked: true, book: async () => { booked += 1; } });
    await running(r);
    Object.assign(r.renting[1], { state: 'ended', end_reason });
    r.line.destroy(); // (its host turns the PC off)
    await until('the reason', () => why.test(r.says()));
    assert.deepEqual([booked, r.toasts], [0, []]);
  }
});

test('renter: a PC rents its card again when the app opens. If it can not have it now, a new PC ends and one with files waits', LIMIT, async (t) => {
  const booked = [];
  let again = null;
  const real = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 30_000) return real(fn, ms, ...args);
    again = fn;
    return { unref() {} };
  });
  const book = (...errors) => async (r, ...asked) => {
    booked.push(asked);
    if (errors.length) throw new Error(errors.shift());
    r.renting.push(cardRental({ rental_id: 'c2', created_at: '2026-12-29T11:00:00Z' }));
    return r.renting.at(-1);
  };
  const files = { started: true, cardWorked: true };

  const closed = await paid(t, [YES], { ...files, cards: [cardRental({ state: 'ended', end_reason: 'gpu_not_confirmed' })], book: book() });
  await running(closed);
  assert.deepEqual(booked, [['p', PAID, false]], 'at the price I saw when I rented it');

  const fresh = await paid(t, [YES], { cards: [], book: book(GPU_PC_BUSY) });
  await until('the end', () => fresh.toasts.length);
  assert.deepEqual([fresh.story, fresh.toasts, fresh.says()], [['ended'], [GPU_PC_ENDED], ENDED]);

  const waits = await paid(t, [YES], { ...files, cards: [], book: book(GPU_PC_BUSY) });
  await until('the wait', () => /^booting: This PC's graphics card is in use or not shared right now\./.test(waits.says()));
  again(); // (30 seconds later)
  await running(waits);

  const offline = await paid(t, [YES], { cards: [], book: book("can't reach the hub") });
  await until('the good answer', () => offline.sent.length);
  assert.deepEqual([offline.story, offline.toasts], [[YES], []], 'no internet ends nothing');

  const left = await paid(t, [YES], { card: { failed: true } }); // (the app said "Nothing was rented", but could not end it)
  await until('the end', () => left.toasts.length);
  assert.deepEqual([left.story, left.toasts], [['ended'], [GPU_PC_ENDED]]);
});
