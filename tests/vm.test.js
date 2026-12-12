'use strict';
// Mini-PC pieces under engine/vm:
// - the QEMU command line (minipc.js). On Windows, QEMU's main loop can wait on at most 64 handles and every virtio
//   queue is one: by default each disk gets one queue per core, so a mini-PC with 16 or more cores (4 disks x 16
//   queues) crashed while booting ("aio_poll: assertion failed: (count < 64)", 8 Dec 2026).
// - the Ubuntu setup's live progress (build-meter.js, ubuntu-image.js): the bar moves inside each step, from what apt
//   prints, instead of sitting still for minutes.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { MiniPC } = require('../engine/vm/minipc');
const { BuildMeter } = require('../engine/vm/build-meter');
const { mapSetup, BUILD_STEPS } = require('../engine/vm/ubuntu-image');

function devices(args) {
  return args.flatMap((a, i) => (a === '-device' ? [args[i + 1]] : []));
}

test('mini-PC disks use one queue each, so many cores stay under the 64-handle limit', () => {
  for (const cores of [1, 2, 18, 22, 64]) {
    const pc = new MiniPC({ id: 'qtest', dir: path.join(os.tmpdir(), 'fc-minipc-args'), cores, ramGb: 4 });
    const args = pc._qemuArgs('whpx', 2222, 4444);
    assert.equal(args[args.indexOf('-smp') + 1], String(cores));
    const disks = devices(args).filter((d) => d.startsWith('virtio-blk-pci,'));
    assert.deepEqual(disks.map((d) => /serial=(\w+)/.exec(d)[1]), ['fcroot', 'fcdata', 'fcswap', 'fcseed'], 'the guest finds its disks by these names');
    for (const d of disks) assert.match(d, /(^|,)num-queues=1(,|$)/, `${d} (${cores} cores)`);
    // net (rx, tx, control) and rng are single-queue: far below 64 whatever the core count.
    const queues = disks.length + 3 + 1;
    assert.ok(queues <= 16, `${queues} queues`);
  }
});

test('Ubuntu setup progress: apt downloads, then parts installed, never backwards; the boot counts console lines', () => {
  const m = new BuildMeter({ bootLines: 100 });
  for (let i = 0; i < 50; i += 1) m.line(`[    1.${i}] booting`);
  assert.deepEqual(m.read(), { fraction: 0.5, detail: '' }, 'before the first step: half of the usual boot lines');
  m.step();
  assert.equal(m.read(), null, 'nothing to count yet');
  // "apt-get update" index downloads come first and are not part of the install
  m.line('Get:1 http://archive.ubuntu.com/ubuntu noble InRelease [256 kB]');
  m.line('21 upgraded, 9 newly installed, 0 to remove and 96 not upgraded.');
  m.line('Need to get 19.6 MB of archives.');
  assert.deepEqual(m.read(), { fraction: 0, detail: 'downloading 0 of 20 MB' }, 'whole MB from 10 MB up');
  m.line('Get:2 http://archive.ubuntu.com/ubuntu noble/main amd64 sudo amd64 1.9.15p5-3ubuntu5 [9,800 kB]');
  assert.deepEqual(m.read(), { fraction: 0.25, detail: 'downloading 9.8 of 20 MB' });
  m.line('Get:3 http://archive.ubuntu.com/ubuntu noble/main amd64 git amd64 1:2.43.0-1ubuntu7 [9.8 MB]');
  for (let i = 0; i < 30; i += 1) m.line(`Unpacking part${i} (1.0) ...`);
  for (let i = 0; i < 15; i += 1) m.line(`Setting up part${i} (1.0) ...`);
  assert.deepEqual(m.read(), { fraction: 0.875, detail: 'installed 23 of 30 parts' });
  // a second apt run in the same step adds parts: the bar does not go back
  m.line('0 upgraded, 30 newly installed, 0 to remove and 96 not upgraded.');
  assert.equal(m.read().fraction, 0.875);
  assert.equal(m.read().detail, 'installed 23 of 60 parts');
  m.step();
  m.line('0 upgraded, 0 newly installed, 4 to remove and 95 not upgraded.');
  m.line('Removing snapd (2.66) ...');
  assert.deepEqual(m.read(), { fraction: 0.25, detail: 'removed 1 of 4 parts' });
  // "apt-get update": package lists, counted against Ubuntu 24.04's 52 lists / 39 MB (never quite the end)
  m.step();
  m.line('Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease');
  m.line('Get:6 http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages [15.0 MB]');
  assert.deepEqual(m.read(), { fraction: 0.9 * (15 / 39), detail: 'downloaded 15 MB of package lists' });
  for (let i = 0; i < 80; i += 1) m.line(`Get:${i + 7} http://archive.ubuntu.com/ubuntu x [1.0 MB]`);
  assert.equal(m.read().fraction, 0.9);
});

test('Ubuntu setup progress: while one big file downloads, the bytes the guest received move the bar every second', () => {
  const m = new BuildMeter();
  m.net(500e6); // everything before (the guest's whole time so far)
  m.step();
  assert.equal(m.net(500e6), false, 'nothing new');
  m.line('Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease');
  m.line('Get:6 http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages [15.0 MB]'); // printed when it STARTS
  assert.equal(m.net(500e6 + 19.5e6), true);
  assert.equal(m.read().detail, 'downloaded 20 MB of package lists');
  assert.equal(m.read().fraction, 0.45);
  // the install: 3 parts, all 3 downloads start at once (apt prints them together), then 96 MB come in slowly
  m.step();
  m.line('0 upgraded, 3 newly installed, 0 to remove and 96 not upgraded.');
  m.line('Need to get 95.8 MB of archives.');
  for (const [i, size] of [[1, '70.1 MB'], [2, '25.6 MB'], [3, '96 kB']]) m.line(`Get:${i} https://packages.mozilla.org/apt mozilla/main amd64 p${i} amd64 1 [${size}]`);
  assert.deepEqual(m.read(), { fraction: 0, detail: 'downloading 0 of 96 MB' }, 'started is not downloaded');
  m.net(m.rx + 47.9e6);
  assert.deepEqual(m.read(), { fraction: 0.25, detail: 'downloading 48 of 96 MB' });
  m.net(m.rx + 60e6); // a bit more than apt said (network overhead): still not done until apt says so
  assert.equal(m.read().fraction, 0.495);
  m.line('Fetched 95.8 MB in 31s (3,090 kB/s)');
  assert.deepEqual(m.read(), { fraction: 0.5, detail: 'installed 0 of 3 parts' });
  m.line('Unpacking firefox (133.0~build1) ...');
  m.line('Setting up firefox (133.0~build1) ...');
  assert.deepEqual(m.read(), { fraction: 0.5 + 0.5 * (2 / 6), detail: 'installed 1 of 3 parts' });
});

test('Ubuntu setup progress: a step that starts again (a download tried again) counts again, the bar does not go back', () => {
  const m = new BuildMeter();
  m.step();
  m.line('0 upgraded, 10 newly installed, 0 to remove and 0 not upgraded.');
  m.line('Need to get 20.0 MB of archives.');
  m.line('Get:1 http://security.ubuntu.com/ubuntu x/main amd64 libheif1 amd64 1 [10.0 MB]');
  assert.deepEqual(m.read(), { fraction: 0.25, detail: 'downloading 10 of 20 MB' });
  m.again(); // "installing the desktop, try 2 of 4"
  assert.deepEqual(m.read(), { fraction: 0.25, detail: '' }, 'holds the bar while it waits and gets fresh lists');
  m.line('0 upgraded, 2 newly installed, 0 to remove and 0 not upgraded.');
  m.line('Need to get 4.0 MB of archives.');
  assert.deepEqual(m.read(), { fraction: 0.25, detail: 'downloading 0 of 4 MB' }, 'the new try has its own numbers');
  m.line('Fetched 4.0 MB in 2s (2,000 kB/s)');
  for (const p of ['a', 'b']) {
    m.line(`Unpacking ${p} (1) ...`);
    m.line(`Setting up ${p} (1) ...`);
  }
  assert.deepEqual(m.read(), { fraction: 1 * 0.99, detail: 'installed 2 of 2 parts' });
});

test('Ubuntu setup progress: the whole bar is shared out by time, in order, from 30 to 77', () => {
  assert.equal(mapSetup(0), 30);
  assert.equal(mapSetup(100), 77);
  assert.equal(mapSetup(35), 45);
  assert.equal(mapSetup(42.5), 53.5, 'halfway through "installing the desktop"');
  let last = 0;
  for (let raw = 0; raw <= 100; raw += 0.5) {
    assert.ok(mapSetup(raw) >= last, `${raw}`);
    last = mapSetup(raw);
  }
  assert.deepEqual(BUILD_STEPS, [...BUILD_STEPS].sort((a, b) => a - b));
});

test("the renter is root inside the mini-PC, so a screen log that grows too big is switched off (the host's disk stays safe)", async () => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-serial-cap-'));
  const pc = new MiniPC({ id: 'serialcap', dir, cores: 2, ramGb: 2, serialMaxBytes: 1000 });
  const calls = [];
  pc._qmp = { execute: async (cmd, args) => { calls.push({ cmd, args }); return {}; } };
  const child = {};
  pc._proc = child;
  fs.writeFileSync(pc._file('serial'), 'x'.repeat(500));
  pc._watchSerial(child);
  const until = Date.now() + 6500;
  while (Date.now() < until && calls.length === 0) await new Promise((r) => setTimeout(r, 200));
  assert.equal(calls.length, 0, 'a small log stays on');
  fs.appendFileSync(pc._file('serial'), 'y'.repeat(1000));
  const until2 = Date.now() + 6500;
  while (Date.now() < until2 && calls.length === 0) await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(calls, [{ cmd: 'chardev-change', args: { id: 'ser0', backend: { type: 'null', data: {} } } }]);
  assert.equal(pc._serialWatch, null, 'checked once, then it stops watching');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('three Ubuntu desktops: 24.04, 26.04 and 26.10, each its own image file and official download', () => {
  const img = require('../engine/vm/ubuntu-image');
  assert.deepEqual(img.DESKTOP_OSES, ['ubuntu', 'ubuntu2604', 'ubuntu2610']);
  assert.deepEqual(img.DESKTOP_OSES.map((os2) => img.variantOf(os2).VERSION), ['fc-ubuntu-v4', 'fc-ubuntu2604-v2', 'fc-ubuntu2610-v2']);
  for (const os2 of img.DESKTOP_OSES) {
    const v = img.variantOf(os2);
    assert.match(v.base, /^https:\/\/cloud-images\.ubuntu\.com\/releases\/[a-z]+\/release$/);
    assert.match(v.file, /^ubuntu-\d\d\.\d\d-server-cloudimg-amd64\.img$/);
    assert.ok(img.imagePath(os2).endsWith(`${v.VERSION}.qcow2`));
    assert.ok(img.workDir(os2).endsWith(`${v.VERSION}.build`));
  }
  assert.equal(img.variantOf().os, 'ubuntu', 'no name: Ubuntu 24.04, as before');
  assert.throws(() => img.variantOf('ubuntu99'), /no Ubuntu image/);
  assert.equal(require('../engine/vm/base-image').VERSION, 'fc-base-v4');
});

test('low rights (Windows): QEMU may only write in its own mini-PC folder; if that fails, everything runs as before', { skip: process.platform !== 'win32' }, async (t) => {
  const fs = require('node:fs');
  const { execFileSync } = require('node:child_process');
  const lowrights = require('../engine/vm/lowrights');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-lowrights-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A stand-in for QEMU: Windows' cmd.exe, copied (Windows starts a program at most at its file's level).
  const exe = path.join(dir, 'fake-qemu.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), exe);
  const vm = path.join(dir, 'vm');
  const other = path.join(dir, 'host-files');
  fs.mkdirSync(vm);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(vm, 'data.qcow2'), 'a disk from before this update');
  const run = (cmd) => {
    try {
      // cmd.exe reads its own quotes: pass the line as it is (/s /c "...").
      return execFileSync(exe, ['/d', '/s', '/c', `"${cmd}"`], {
        encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch (e) {
      return `failed: ${String(e.stderr || e.message).trim()}`;
    }
  };
  lowrights.reset();
  const logs = [];
  assert.equal(await lowrights.prepare({ exe, dirs: [vm], log: (l) => logs.push(l) }), true);
  assert.equal(await lowrights.isLow(exe), true);
  assert.equal(await lowrights.isLow(path.join(vm, 'data.qcow2')), true, 'disks made before the update too');
  assert.equal(run(`echo disk>"${path.join(vm, 'new.qcow2')}" && echo ok`), 'ok', 'it writes its own disks');
  assert.equal(run(`echo x>>"${path.join(vm, 'data.qcow2')}" && echo ok`), 'ok');
  assert.match(run(`echo x>"${path.join(other, 'a.txt')}" && echo ok`), /denied/i, 'but nothing outside its folder');
  assert.equal(fs.existsSync(path.join(other, 'a.txt')), false);
  assert.match(run(`whoami /groups | findstr /c:"Low Mandatory Level"`), /Low Mandatory Level/);

  // A folder that can't get low rights: QEMU goes back to normal rights (it must be able to write its disks).
  lowrights.reset();
  assert.equal(await lowrights.prepare({ exe, dirs: [path.join(dir, 'no-such-folder')], log: (l) => logs.push(l) }), false);
  assert.equal(await lowrights.isLow(exe), false);
  assert.equal(run(`echo x>"${path.join(other, 'b.txt')}" && echo ok`), 'ok');
  assert.ok(logs.some((l) => /low rights not used/.test(l)), logs.join(' | '));
  // ... and stays off until FastCompute restarts.
  assert.equal(await lowrights.prepare({ exe, dirs: [vm] }), false);
  assert.equal(await lowrights.isLow(exe), false);

  // Two mini-PCs starting at once, one folder can't be labelled: afterwards QEMU is normal and stays normal (never
  // low with a folder it can't write).
  lowrights.reset();
  const both = await Promise.all([
    lowrights.prepare({ exe, dirs: [vm] }),
    lowrights.prepare({ exe, dirs: [path.join(dir, 'also-missing')] }),
  ]);
  assert.deepEqual(both, [true, false]);
  assert.equal(await lowrights.isLow(exe), false);
  assert.equal(await lowrights.prepare({ exe, dirs: [vm] }), false);
  assert.equal(await lowrights.isLow(exe), false);

  // Turned off after an earlier run left QEMU's file low: it is set back to normal.
  lowrights.reset();
  assert.equal(await lowrights.prepare({ exe, dirs: [vm] }), true);
  assert.equal(await lowrights.isLow(exe), true);
  lowrights.reset(); // (the app starts again)
  process.env.FASTCOMPUTE_QEMU_LOWRIGHTS = '0';
  try {
    assert.equal(await lowrights.prepare({ exe, dirs: [vm] }), false, 'can be turned off');
    assert.equal(await lowrights.isLow(exe), false, 'and then QEMU runs with normal rights again');
  } finally {
    delete process.env.FASTCOMPUTE_QEMU_LOWRIGHTS;
    lowrights.reset();
  }

  // A file QEMU writes outside its folder (a live backup): opened up while it writes, normal again afterwards.
  const backup = path.join(other, 'backup.qcow2.part');
  fs.writeFileSync(backup, '');
  await lowrights.prepare({ exe, dirs: [vm] });
  assert.match(run(`echo x>>"${backup}" && echo ok`), /denied/i);
  await lowrights.labelFile(backup, 'Low');
  assert.equal(run(`echo x>>"${backup}" && echo ok`), 'ok');
  await lowrights.labelFile(backup, 'Medium');
  assert.equal(await lowrights.isLow(backup), false);
  assert.match(run(`echo x>>"${backup}" && echo ok`), /denied/i);
  await assert.rejects(lowrights.labelFile(path.join(other, 'gone.part'), 'Low'), /is not there/);
  lowrights.reset();
});