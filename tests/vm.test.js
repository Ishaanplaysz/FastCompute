'use strict';
// Mini-PC pieces under engine/vm:
// - the QEMU command line (minipc.js). On Windows, QEMU's main loop can wait on at most 64 handles and every virtio
//   queue is one: by default each disk gets one queue per core, so a mini-PC with 16 or more cores (4 disks x 16
//   queues) crashed while booting ("aio_poll: assertion failed: (count < 64)", 8 Dec 2026).
// - the Ubuntu setup's live progress (build-meter.js, ubuntu-image.js): the bar moves inside each step, from what apt
//   prints, instead of sitting still for minutes.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaultRoot } = require('../engine/profile');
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

test('an extra disk: one more disk with its own name; a missing or broken one never stops the mini-PC', async () => {
  const { diskBytes, makeExtraDisk } = require('../engine/vm/extra-disk');
  const dir = path.join(defaultRoot(), 'test', `extra-disk-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const file = path.join(dir, 'extra.qcow2');
  const logs = [];
  const pc = new MiniPC({ id: 'extra', dir: path.join(dir, 'pc'), extraDisk: file, log: (l) => logs.push(l) });
  const serials = () => devices(pc._qemuArgs('whpx', 2222, 4444)).flatMap((d) => /^virtio-blk-pci,.*serial=(\w+),num-queues=1(?:,|$)/.exec(d)?.[1] || []);
  try {
    pc._extra = await pc._readyExtraDisk();
    assert.deepEqual(serials(), ['fcroot', 'fcdata', 'fcswap', 'fcseed'], 'no disk file: it starts without it');
    assert.match(logs.join('\n'), /starting without the extra disk/);

    await makeExtraDisk({ file, gb: 5 });
    pc._extra = await pc._readyExtraDisk();
    assert.deepEqual(serials(), ['fcroot', 'fcdata', 'fcswap', 'fcseed', 'fcextra']);
    const info = JSON.parse(await require('../engine/vm/qemu').qemuImg(['info', '--output=json', file]));
    assert.equal(info['virtual-size'], diskBytes(5));
    assert.ok(diskBytes(5) < 5e9 && diskBytes(5) > 4.99e9 && diskBytes(5) % 2 ** 20 === 0);

    fs.appendFileSync(file, 'the files of the renter');
    const before = fs.readFileSync(file);
    await makeExtraDisk({ file, gb: 9 });
    assert.ok(fs.readFileSync(file).equals(before), 'a disk that is there is never made again');

    fs.writeFileSync(file, 'not a disk');
    assert.equal(await pc._readyExtraDisk(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("the mini-PC's own network: no way out of the guest and no IPv6; SSH comes in on 127.0.0.1 only", () => {
  const pc = new MiniPC({ id: 'nettest', dir: path.join(os.tmpdir(), 'fc-minipc-args') });
  const args = pc._qemuArgs('whpx', 2222, 4444);
  assert.equal(args[args.indexOf('-netdev') + 1], 'user,id=n0,restrict=on,ipv6=off,hostfwd=tcp:127.0.0.1:2222-:22');
  assert.equal(args[args.indexOf('-display') + 1], 'none');
  assert.ok(!devices(args).some((d) => d.includes('gpu')));
});

test('guest graphics require a current lease, low rights, WHPX and an offline network', async () => {
  let live = true;
  const pc = new MiniPC({ id: 'graphics', dir: path.join(os.tmpdir(), 'fc-minipc-args'), ramGb: 4, checkGraphicsLease: () => live });
  const args = (accel = 'whpx') => pc._qemuArgs(accel, 2222, 4444);
  assert.throws(() => args(), /graphics lease/);
  pc.lowRights = true;
  assert.throws(() => args('tcg'), /graphics lease/);
  const enabled = args();
  assert.equal(enabled[enabled.indexOf('-display') + 1], 'egl-headless');
  assert.match(enabled[enabled.indexOf('-netdev') + 1], /,restrict=on,ipv6=off,/);
  assert.equal(devices(enabled).filter((d) => /^virtio-gpu-gl-pci,.*venus=on/.test(d)).length, 1);
  await assert.rejects(pc.enableInternet({}), /offline/);
  live = false;
  assert.throws(() => args(), /graphics lease/);
});

test('guest proof accepts the one selected Venus adapter, never CPU fallback or a second device', () => {
  const { isArc } = require('../engine/vm/guest-graphics');
  const info = 'vendorID = 0x8086\ndeviceID = 0x7d55\ndeviceType = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU\n'
    + 'deviceName = Virtio-GPU Venus (Intel(R) Arc(TM) Graphics)';
  assert.ok(isArc(info));
  for (const invalid of [info.replace('7d55', '1234'), info.replace('Virtio-GPU Venus', 'llvmpipe'), `${info}\n${info}`, `${info}\nlavapipe`]) {
    assert.equal(isArc(invalid), false);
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

test('a builder that exits before opening its console cannot finish on output from a previous attempt', async (t) => {
  const fs = require('node:fs');
  const { runBuilder } = require('../engine/vm/base-image');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-builder-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const serialLog = path.join(dir, 'serial.log');
  const netLog = path.join(dir, 'serial.net.log');
  fs.writeFileSync(serialLog, 'FCB:100:done\n');
  fs.writeFileSync(netLog, 'FCNET:123456\n');
  // Node rejects QEMU's options before writing a byte, like a VM that fails to start.
  t.mock.method(require('../engine/vm/lowrights'), 'prepare', async () => true);
  t.mock.method(require('../engine/vm/paths'), 'qemuSystemExe', () => process.execPath);
  await assert.rejects(runBuilder({
    accel: 'whpx', root: path.join(dir, 'root.qcow2'), cidata: path.join(dir, 'cidata.img'),
    serialLog, steps: [10, 50], log: () => {}, progress: () => {},
  }), /before provisioning finished/);
  assert.equal(fs.existsSync(serialLog), false);
  assert.equal(fs.existsSync(netLog), false);
  assert.equal(fs.readFileSync(`${serialLog}.previous`, 'utf8'), 'FCB:100:done\n');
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

test('two Ubuntu desktops: 26.04 and 26.10, each its own image file and official download', () => {
  const img = require('../engine/vm/ubuntu-image');
  assert.deepEqual(img.DESKTOP_OSES, ['ubuntu2604', 'ubuntu2610']);
  assert.deepEqual(img.DESKTOP_OSES.map((os2) => img.variantOf(os2).VERSION), ['fc-ubuntu2604-v4', 'fc-ubuntu2610-v4']);
  for (const os2 of img.DESKTOP_OSES) {
    const v = img.variantOf(os2);
    assert.match(v.base, /^https:\/\/cloud-images\.ubuntu\.com\/releases\/[a-z]+\/release$/);
    assert.match(v.file, /^ubuntu-\d\d\.\d\d-server-cloudimg-amd64\.img$/);
    assert.ok(img.imagePath(os2).endsWith(`${v.VERSION}.qcow2`));
    assert.ok(img.workDir(os2).endsWith(`${v.VERSION}.build`));
  }
  assert.equal(img.variantOf().os, 'ubuntu2604', 'no name: Ubuntu 26.04');
  assert.throws(() => img.variantOf('ubuntu99'), /no Ubuntu image/);
  assert.equal(require('../engine/vm/base-image').VERSION, 'fc-base-v4');
});

test('low rights (Windows): QEMU may only write in its own mini-PC folder; when that is not sure, it does not start (never normal rights)', { skip: process.platform !== 'win32' }, async (t) => {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const { execFileSync } = require('node:child_process');
  const lowrights = require('../engine/vm/lowrights');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-lowrights-'));
  t.after(() => {
    delete process.env.FASTCOMPUTE_QEMU_LOWRIGHTS;
    lowrights.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // A stand-in for QEMU: Windows' cmd.exe, copied (Windows starts a program at most at its file's level).
  const exe = path.join(dir, 'fake-qemu.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), exe);
  const vm = path.join(dir, 'vm');
  const other = path.join(dir, 'host-files');
  const data = path.join(vm, 'data.qcow2');
  fs.mkdirSync(vm);
  fs.mkdirSync(other);
  fs.writeFileSync(data, 'a disk from before low rights');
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
  const refused = (e) => e.code === lowrights.LOWRIGHTS_CODE && e.message === lowrights.LOWRIGHTS_FAILED;
  const logs = [];
  const log = (l) => logs.push(l);
  lowrights.reset({ asar: null }); // a dev copy: no list of shipped files
  assert.equal(await lowrights.prepareFolder(vm, log), true, 'the folder gets its label first');
  assert.equal(await lowrights.isLow(data), true, 'a disk that was already in it gets it from the folder');
  assert.equal(await lowrights.prepare({ exe, dirs: [vm], files: [data], log }), true);
  assert.equal(await lowrights.isLow(exe), true);
  assert.ok(logs.some((l) => /not checked \(a dev copy/.test(l)), logs.join(' | '));
  assert.equal(run(`echo disk>"${path.join(vm, 'new.qcow2')}" && echo ok`), 'ok', 'it writes its own disks');
  assert.equal(run(`echo x>>"${data}" && echo ok`), 'ok');
  assert.match(run(`echo x>"${path.join(other, 'a.txt')}" && echo ok`), /denied/i, 'but nothing outside its folder');
  assert.equal(fs.existsSync(path.join(other, 'a.txt')), false);
  assert.match(run(`whoami /groups | findstr /c:"Low Mandatory Level"`), /Low Mandatory Level/);

  // Low-rights code (someone who broke out of a mini-PC) leaves a file in its folder that nobody may relabel: icacls /T
  // over the folder fails on it (and low rights used to be switched off then). The folder is not relabelled again.
  const locked = path.join(vm, 'locked.bin');
  assert.equal(run(`echo x>"${locked}" && icacls "${locked}" /deny *S-1-3-4:(RC,WO,WDAC) /deny "%USERNAME%:(WO)" /Q >nul && echo ok`), 'ok');
  assert.equal(await lowrights.prepareFolder(vm, log), true);
  assert.equal(await lowrights.prepare({ exe, dirs: [vm], files: [data], log }), true);
  assert.match(run(`echo x>"${path.join(other, 'b.txt')}" && echo ok`), /denied/i, 'still low rights');

  // A disk QEMU must write can't be labelled: that mini-PC does not start, and QEMU's file stays low.
  assert.equal(run(`icacls "${data}" /deny "%USERNAME%:(WO)" /Q >nul && echo ok`), 'ok');
  logs.length = 0;
  await assert.rejects(lowrights.prepare({ exe, dirs: [vm], files: [data], log }), refused);
  assert.ok(logs.some((l) => /low rights could not be set up/.test(l) && /data\.qcow2/.test(l)), logs.join(' | '));
  assert.equal(await lowrights.isLow(exe), true, 'never back to normal rights');
  execFileSync('icacls', [data, '/remove:d', process.env.USERNAME], { windowsHide: true, stdio: 'ignore' });
  assert.equal(await lowrights.prepare({ exe, dirs: [vm], files: [data] }), true, 'nothing was switched off: the next start works');

  // A folder that is not there, or a mini-PC folder that became a link: refused (two starts at once: only that one).
  await assert.rejects(lowrights.prepare({ exe, dirs: [path.join(dir, 'no-such-folder')] }), refused);
  const linked = path.join(dir, 'vm-link');
  fs.symlinkSync(other, linked, 'junction');
  await assert.rejects(lowrights.prepareFolder(linked), refused);
  await assert.rejects(lowrights.prepare({ exe, dirs: [linked] }), refused);
  assert.equal(await lowrights.isLow(other), false);
  const both = await Promise.all([
    lowrights.prepare({ exe, dirs: [vm] }),
    lowrights.prepare({ exe, dirs: [path.join(dir, 'also-missing')] }).catch((e) => e),
  ]);
  assert.equal(both[0], true);
  assert.ok(refused(both[1]), String(both[1]));
  assert.equal(await lowrights.isLow(exe), true);

  // A dev copy can turn low rights off (QEMU's file is set back to normal); the installed app ignores that switch.
  process.env.FASTCOMPUTE_QEMU_LOWRIGHTS = '0';
  assert.equal(await lowrights.prepareFolder(vm), false);
  assert.equal(await lowrights.prepare({ exe, dirs: [vm] }), false, 'a dev copy can turn it off');
  assert.equal(await lowrights.isLow(exe), false, 'and then QEMU runs with normal rights again');
  const bytes = fs.readFileSync(exe);
  lowrights.reset({ asar: path.join(dir, 'app.asar'), qemu: [bytes.length, crypto.createHash('sha256').update(bytes).digest('hex')] });
  logs.length = 0;
  assert.equal(await lowrights.prepare({ exe, dirs: [vm], log }), true, 'the installed app always uses low rights');
  assert.equal(await lowrights.isLow(exe), true);
  assert.ok(logs.some((l) => /is ignored/.test(l)), logs.join(' | '));
  delete process.env.FASTCOMPUTE_QEMU_LOWRIGHTS;
  // ... and only starts the QEMU it shipped.
  fs.appendFileSync(exe, 'changed');
  await assert.rejects(lowrights.prepare({ exe, dirs: [vm] }), (e) => e.code === lowrights.QEMU_CHANGED_CODE && e.message === lowrights.QEMU_CHANGED);
  assert.equal(await lowrights.isLow(exe), true);
  lowrights.reset({ asar: null });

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
});

test("the installed app only starts the QEMU it shipped (the tamper lock's list): low-rights code could rewrite QEMU's file", async (t) => {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const lowrights = require('../engine/vm/lowrights');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-qemu-check-'));
  t.after(() => {
    lowrights.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const exe = path.join(dir, 'qemu-system-x86_64.exe');
  fs.writeFileSync(exe, crypto.randomBytes(300_000));
  const entry = () => [fs.statSync(exe).size, crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex')];
  const changed = (e) => e.code === lowrights.QEMU_CHANGED_CODE && e.message === lowrights.QEMU_CHANGED;
  const logs = [];
  const log = (l) => logs.push(l);
  lowrights.reset({ asar: null });
  assert.equal(await lowrights.checkQemu(exe, log), false, 'a dev copy has no list');
  assert.ok(logs.some((l) => /not checked \(a dev copy/.test(l)), logs.join(' | '));

  // The list as the installer build writes it (manifest.json in resources\app.asar; a plain folder stands in for it).
  const asar = path.join(dir, 'app.asar');
  fs.mkdirSync(asar);
  const list = (files) => fs.writeFileSync(path.join(asar, 'manifest.json'), JSON.stringify({ version: '0.0.2.1', files }));
  list({ 'vendor/qemu/qemu-img.exe': [1, '0'.repeat(64)], 'vendor/qemu/qemu-system-x86_64.exe': entry() });
  lowrights.reset({ asar });
  assert.equal(await lowrights.checkQemu(exe, log), true);
  // Rewritten: other bytes of the same size, or more bytes.
  fs.writeFileSync(exe, crypto.randomBytes(300_000));
  logs.length = 0;
  await assert.rejects(lowrights.checkQemu(exe, log), changed);
  assert.ok(logs.some((l) => /not the one FastCompute shipped/.test(l)), logs.join(' | '));
  list({ 'vendor/qemu/qemu-system-x86_64.exe': entry() });
  lowrights.reset({ asar });
  fs.appendFileSync(exe, 'x');
  await assert.rejects(lowrights.checkQemu(exe, log), changed);
  // Can't be checked (QEMU not in the list, no list, no QEMU): not started either.
  list({ 'vendor/qemu/qemu-img.exe': [1, '0'.repeat(64)] });
  lowrights.reset({ asar });
  await assert.rejects(lowrights.checkQemu(exe, log), changed);
  lowrights.reset({ asar: path.join(dir, 'missing.asar') });
  await assert.rejects(lowrights.checkQemu(exe, log), changed);
  lowrights.reset({ asar, qemu: entry() });
  await assert.rejects(lowrights.checkQemu(path.join(dir, 'gone.exe'), log), changed);
});

test('a mini-PC does not start when its folder became a link, or when the QEMU that started is not the one shipped', { skip: process.platform !== 'win32' }, async (t) => {
  const fs = require('node:fs');
  const lowrights = require('../engine/vm/lowrights');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-minipc-refuse-'));
  const vendorBefore = process.env.FASTCOMPUTE_VENDOR;
  t.after(() => {
    if (vendorBefore === undefined) delete process.env.FASTCOMPUTE_VENDOR;
    else process.env.FASTCOMPUTE_VENDOR = vendorBefore;
    lowrights.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const logs = [];
  const log = (l) => logs.push(l);
  // Low-rights code can turn its own (emptied) folder into a link, e.g. to another mini-PC's folder: refused before
  // anything is written through it, with the short reason the host and the renter see.
  const target = path.join(dir, 'host-files');
  fs.mkdirSync(target);
  const linked = path.join(dir, 'vm-link');
  fs.symlinkSync(target, linked, 'junction');
  lowrights.reset({ asar: null });
  const pc = new MiniPC({ id: 'linkcheck', dir: linked, baseImage: async () => path.join(dir, 'base.qcow2'), log });
  await assert.rejects(pc.start(), (e) => e.message === lowrights.LOWRIGHTS_FAILED);
  assert.equal(pc.state, 'error');
  assert.deepEqual(fs.readdirSync(target), [], 'nothing was written through the link');

  // QEMU's file swapped just before the start (after the check): checked again once it runs, and stopped.
  const vendor = path.join(dir, 'vendor');
  fs.mkdirSync(path.join(vendor, 'qemu'), { recursive: true });
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), path.join(vendor, 'qemu', 'qemu-system-x86_64.exe'));
  process.env.FASTCOMPUTE_VENDOR = vendor;
  const pc2 = new MiniPC({ id: 'swapcheck', dir: path.join(dir, 'vm'), log });
  fs.mkdirSync(pc2.dir);
  lowrights.reset({ asar: path.join(dir, 'app.asar'), qemu: [1, '0'.repeat(64)] });
  await assert.rejects(pc2._launch('tcg'), (e) => e.code === lowrights.QEMU_CHANGED_CODE && e.message === lowrights.QEMU_CHANGED);
  assert.equal(pc2._proc, null, 'that QEMU was stopped');
  assert.ok(logs.some((l) => /not the one FastCompute shipped/.test(l)), logs.join(' | '));
});

// A backup comes from ANOTHER PC: at a failover the standby restores it (MiniPC._restoreDataDisk). qemu-img must never
// read it before the check, and must never guess its format (a VMDK text file names other files, even \\server\share
// ones, and qemu-img opens them). The VMDK files here name a file in the test folder, never a network path.
const vmdkText = (extent) => `# Disk DescriptorFile\nversion=1\nCID=fffffffe\nparentCID=ffffffff\ncreateType="monolithicFlat"\n\n# Extent description\nRW 2048 FLAT "${extent}" 0\n`;

function restoreRig(t) {
  const fs = require('node:fs');
  const qemu = require('../engine/vm/qemu');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-restore-check-'));
  const { imageInfo, qemuImg } = qemu;
  t.after(() => {
    Object.assign(qemu, { imageInfo, qemuImg });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const pc = new MiniPC({ id: 'restorecheck', dir: path.join(dir, 'vm') });
  fs.mkdirSync(pc.dir);
  const data = pc._file('data');
  // Every qemu-img run of the restore goes through these two.
  const used = [];
  qemu.imageInfo = (...a) => { used.push(['info', ...a]); return imageInfo(...a); };
  qemu.qemuImg = (args, ...rest) => { used.push(args); return qemuImg(args, ...rest); };
  const refused = async (file, why) => {
    used.length = 0;
    await assert.rejects(pc._restoreDataDisk(file, data, 1), why);
    assert.deepEqual(used, [], `qemu-img never read ${path.basename(file)}`);
    assert.equal(fs.existsSync(data), false);
  };
  return { fs, qemu, dir, pc, data, used, refused, imageInfo, qemuImg };
}

test('a backup from another PC that is no qcow2 (a VMDK file naming another file) is refused before qemu-img reads it', async (t) => {
  const { fs, qemu, dir, refused } = restoreRig(t);
  const vmdk = path.join(dir, 'vmdk.qcow2');
  fs.writeFileSync(vmdk, vmdkText(path.join(dir, 'elsewhere.vmdk')));
  assert.throws(() => qemu.checkStandaloneQcow2(vmdk), /^Error: vmdk\.qcow2 is not a qcow2 image$/);
  await refused(vmdk, /restoreDataDisk: vmdk\.qcow2 is not a qcow2 image/);
});

test('a backup from another PC with a backing or data file is refused before qemu-img reads it; a plain qcow2 is restored, qemu-img told the format', {
  skip: !require('node:fs').existsSync(require('../engine/vm/paths').qemuImgExe()) && 'no bundled qemu-img',
}, async (t) => {
  const { fs, qemu, dir, pc, data, used, refused, imageInfo, qemuImg } = restoreRig(t);
  // Why: the bundled qemu-img, left to guess, opens the file a VMDK names. Told "qcow2", it refuses at once.
  const vmdk = path.join(dir, 'vmdk.qcow2');
  fs.writeFileSync(vmdk, vmdkText(path.join(dir, 'elsewhere.vmdk')));
  const guessed = await qemu.run(require('../engine/vm/paths').qemuImgExe(), ['info', '--output=json', vmdk]);
  assert.match(guessed.stderr, /elsewhere\.vmdk/);
  await assert.rejects(imageInfo(vmdk, { format: 'qcow2' }), (e) => /not in qcow2 format/.test(e.message) && !/elsewhere/.test(e.message));

  const hostFile = path.join(dir, 'host-secret.txt');
  fs.writeFileSync(hostFile, 'host secret\n');
  const backed = path.join(dir, 'backing.qcow2');
  await qemuImg(['create', '-q', '-f', 'qcow2', '-b', hostFile, '-F', 'raw', backed, '1G']);
  await refused(backed, /restoreDataDisk: backing\.qcow2 must be a standalone qcow2 \(it names a backing file\)/);
  const external = path.join(dir, 'datafile.qcow2');
  await qemuImg(['create', '-q', '-f', 'qcow2', '-o', `data_file=${qemu.optValue(path.join(dir, 'host-data.raw'))}`, external, '1M']);
  await refused(external, /restoreDataDisk: datafile\.qcow2 must be a standalone qcow2 \(it names an external data file\)/);

  const good = path.join(dir, 'good.qcow2');
  await qemuImg(['create', '-q', '-f', 'qcow2', good, '64M']);
  qemu.checkStandaloneQcow2(good);
  used.length = 0;
  assert.equal(await pc._restoreDataDisk(good, data, 1), 1, 'restored and grown to the 1 GB disk');
  assert.deepEqual(used[0], ['info', good, { format: 'qcow2' }]);
  assert.deepEqual(used.slice(1).map((a) => a[0]), ['convert', 'resize']);
  for (const args of used.slice(1)) assert.equal(args[args.indexOf('-f') + 1], 'qcow2', args.join(' '));
  assert.equal((await imageInfo(data, { format: 'qcow2' }))['virtual-size'], 2 ** 30);
});

// The first start after an install can take minutes: the virus scanner reads all of QEMU's files first. That used to
// count as "this PC can't share mini-PCs" until the PC was restarted (29 Dec 2026).
test('a QEMU that is only slow to answer does not make this a slow PC', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-accel-'));
  const qemuJs = require.resolve('../engine/vm/qemu');
  const loaded = require.cache[qemuJs];
  const names = ['FASTCOMPUTE_VENDOR', 'LOCALAPPDATA', 'PROMPT'];
  const before = names.map((name) => process.env[name]);
  t.after(() => {
    require.cache[qemuJs] = loaded;
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  // cmd.exe plays QEMU: it runs and waits, and its prompt can be the word QEMU greets with.
  fs.mkdirSync(path.join(dir, 'qemu'));
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), path.join(dir, 'qemu', 'qemu-system-x86_64.exe'));
  Object.assign(process.env, { FASTCOMPUTE_VENDOR: dir, LOCALAPPDATA: dir, PROMPT: '$g' });
  delete require.cache[qemuJs];
  const { probeAccel } = require('../engine/machine');
  const saved = path.join(dir, 'FastCompute', 'accel-probe.json');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const early = probeAccel(30_000);
  t.mock.timers.tick(30_000);
  assert.equal(await early, null, 'the app opens without the answer');
  const late = probeAccel();
  t.mock.timers.tick(270_000);
  assert.equal(await late, 'tcg', 'the same check, not a second one');
  assert.equal(fs.existsSync(saved), false, 'and it is not remembered');

  process.env.PROMPT = '"QMP"';
  assert.equal(await probeAccel(), 'whpx', 'the next one who asks gets the real answer');
  assert.equal(JSON.parse(fs.readFileSync(saved, 'utf8')).accel, 'whpx');
  t.mock.timers.tick(3000); // (ends the stand-in)
});