'use strict';
// The Windows helper that starts a GPU PC (scripts/gpu-vm-helper.cs). Nothing here starts a PC: without administrator
// rights Windows refuses at the last step, and with them that one test is skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const windows = process.platform === 'win32';
const base = windows && path.join(process.env.LOCALAPPDATA, 'FastCompute', 'test');
const VM = '5d0c9a52-3f0e-4c55-9a0b-0f6f6c1f7a11';
let dir, exe, sid, probe;

const compile = (out, ...more) => execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
  '/nologo', '/warnaserror', '/target:exe', '/platform:x64', `/out:${out}`, '/r:System.Web.Extensions.dll', '/r:System.ServiceProcess.dll',
  '/r:System.Core.dll', path.join(__dirname, '..', 'scripts', 'gpu-vm-helper.cs'), ...more], { windowsHide: true });

const run = (...args) => {
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true });
  return { code: r.status, ...JSON.parse(r.stdout) };
};

async function serve(t, { as = sid, lab = false, early } = {}) {
  const name = `fc-gpu-test-${crypto.randomUUID()}`;
  const child = spawn(exe, ['serve', '--pipe', name, '--sid', as, ...(lab ? ['--lab'] : [])], { windowsHide: true });
  t.after(() => child.kill());
  const line = once(readline.createInterface({ input: child.stdout }), 'line');
  await early?.(name);
  const [first] = await line;
  assert.equal(JSON.parse(first).ok, true, first);
  return { child, connect: () => connect(name) };
}

async function connect(name) {
  const socket = net.connect(`\\\\.\\pipe\\${name}`);
  await once(socket, 'connect');
  const waiting = new Map();
  const events = [];
  let last = 0;
  const lines = readline.createInterface({ input: socket }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.event) events.push(m);
    else waiting.get(m.id)?.(m);
  });
  for (const stream of [lines, socket]) stream.on('error', () => {});
  let closed = false;
  socket.on('close', () => { closed = true; for (const done of waiting.values()) done({ closed: true }); });
  return {
    socket, events,
    ask: (op, more = {}) => new Promise((resolve) => {
      if (closed || socket.destroyed) { resolve({ closed: true }); return; }
      const id = ++last;
      waiting.set(id, resolve);
      socket.write(`${JSON.stringify({ id, op, ...more })}\n`);
    }),
  };
}

function makePc() {
  const image = path.join(dir, 'image');
  const pc = path.join(dir, 'pc');
  fs.mkdirSync(image, { recursive: true });
  fs.mkdirSync(pc, { recursive: true });
  const sha256 = {};
  for (const [name, key] of [['vmlinuz', 'vmlinuz'], ['initrd.img', 'initrd']]) {
    const bytes = crypto.randomBytes(4096);
    fs.writeFileSync(path.join(image, name), bytes);
    sha256[key] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  fs.writeFileSync(path.join(image, 'image.json'), JSON.stringify({ kernel: 'test', cmdline: 'root=/dev/sda ro console=ttyS0 fcgpu=1 fcdrv=evil', sha256 }));
  const disks = [['blank', '64', path.join(image, 'root.vhdx')], ['child', path.join(image, 'root.vhdx'), path.join(pc, 'root.vhdx')],
    ['blank', '64', path.join(pc, 'data.vhdx')], ['blank', '64', path.join(pc, 'swap.vhdx')], ['seed', path.join(image, 'vmlinuz'), path.join(pc, 'seed.vhd')]];
  for (const [kind, from, to] of disks) {
    fs.rmSync(to, { force: true });
    assert.equal(run('mkdisk', kind, from, to).ok, true, to);
  }
  return { vm: VM, dir: pc, image, cores: 2, ramMb: 1024, gpu: false };
}

test.before(() => {
  if (!windows) return;
  fs.mkdirSync(base, { recursive: true });
  dir = fs.mkdtempSync(path.join(base, 'gpu-helper-test-'));
  exe = path.join(dir, 'fc-gpu-vm.exe');
  compile(exe);
  sid = /S-1-[\d-]+/.exec(execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }))[0];
  probe = run('probe');
});
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test('disks: blank, child and seed are made once and never overwritten', { skip: !windows }, () => {
  const file = (name) => path.join(dir, name);
  assert.deepEqual(run('mkdisk', 'blank', '64', file('blank.vhdx')), { code: 0, ok: true });
  assert.deepEqual(run('mkdisk', 'child', file('blank.vhdx'), file('child.vhdx')), { code: 0, ok: true });
  const raw = crypto.randomBytes((5 << 20) - 100);
  fs.writeFileSync(file('seed.raw'), raw);
  assert.deepEqual(run('mkdisk', 'seed', file('seed.raw'), file('seed.vhd')), { code: 0, ok: true });

  for (const name of ['blank.vhdx', 'child.vhdx']) {
    assert.equal(fs.readFileSync(file(name)).toString('latin1', 0, 8), 'vhdxfile');
    assert.ok(fs.statSync(file(name)).size < 16 << 20, `${name} starts small`);
  }
  const seed = fs.readFileSync(file('seed.vhd'));
  assert.equal(seed.length, (5 << 20) + 512);
  assert.ok(seed.subarray(0, raw.length).equals(raw));
  const footer = Buffer.from(seed.subarray(-512));
  const sum = footer.readUInt32BE(64);
  footer.writeUInt32BE(0, 64);
  assert.equal(sum, ~footer.reduce((a, b) => a + b, 0) >>> 0, 'footer checksum');

  for (const [kind, from, to] of [['blank', '64', 'blank.vhdx'], ['child', file('blank.vhdx'), 'child.vhdx'], ['seed', file('seed.raw'), 'seed.vhd']]) {
    const before = fs.readFileSync(file(to));
    assert.equal(run('mkdisk', kind, from, file(to)).error, 'already-exists');
    assert.ok(fs.readFileSync(file(to)).equals(before));
  }
  assert.equal(run('mkdisk', 'child', file('missing.vhdx'), file('x.vhdx')).error, 'bad-file');
  assert.equal(run('mkdisk', 'blank', '64', 'relative.vhdx').error, 'bad-request');
});

test('the pipe answers only the user it was started for', { skip: !windows }, async (t) => {
  const stranger = await (await serve(t, { as: 'S-1-5-21-1-2-3-1001' })).connect();
  assert.deepEqual(await stranger.ask('hello'), { closed: true });

  const server = await serve(t);
  const first = await server.connect();
  const hello = await first.ask('hello');
  assert.equal(hello.ok, true);
  assert.equal(hello.version, 2);
  assert.ok(Math.abs(Date.now() - hello.started) < 60_000, 'it says since when it runs');
  assert.deepEqual(hello.gpus, probe.gpus);
  for (const { name, driverDate } of probe.gpus) assert.ok(Date.parse(driverDate) < Date.now(), `${name}: ${driverDate}`);
  first.socket.destroy();
  const again = await server.connect();
  assert.equal((await again.ask('hello')).ok, true, 'a new connection works after the old one left');
  assert.equal((await again.ask('quit')).ok, true);
  assert.equal((await once(server.child, 'exit'))[0], 0);
});

test('a client that vanishes never takes the next one with it', { skip: !windows }, async (t) => {
  const pc = makePc();
  const server = await serve(t);
  const busy = probe.elevated ? 'list' : 'create';
  for (let round = 0; round < 40; round++) {
    const gone = await server.connect();
    if (round % 4 > 0) gone.ask('hello');
    if (round % 4 > 1) gone.ask(busy, pc);
    if (round % 4 > 2) await gone.ask('list');
    gone.socket.destroy();
    const next = await server.connect();
    assert.equal((await next.ask('hello')).ok, true, `round ${round}`);
    assert.deepEqual((await next.ask('list')).vms, []);
    assert.deepEqual(next.events, [], 'nothing meant for the old client');
    next.socket.destroy();
  }
});

test('a client that is gone before the helper listens never blocks the pipe', { skip: !windows }, async (t) => {
  const comeAndGo = async (name) => {
    let client;
    while (!client) client = await connect(name).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    client.socket.destroy();
  };
  for (let round = 0; round < 3; round++) {
    const next = await (await serve(t, { early: comeAndGo })).connect();
    assert.equal((await next.ask('hello')).ok, true, `round ${round}`);
  }
});

test('a pipe name that another program already has is never shared', { skip: !windows }, async (t) => {
  const name = `fc-gpu-test-${crypto.randomUUID()}`;
  const other = net.createServer().listen(`\\\\.\\pipe\\${name}`);
  t.after(() => other.close());
  await once(other, 'listening');
  const answer = run('serve', '--pipe', name, '--sid', sid);
  assert.equal(answer.error, 'already-exists');
  assert.equal(answer.code, 1);
});

test('a client that says nothing is let go, and the next one is served', { skip: !windows, timeout: 40_000 }, async (t) => {
  const server = await serve(t);
  const silent = await server.connect();
  const next = await server.connect();
  assert.equal((await next.ask('hello')).ok, true);
  assert.deepEqual(await silent.ask('hello'), { closed: true });
});

test('a PC starts only with the disks the app made for it', { skip: !windows }, async (t) => {
  const pc = makePc();
  const client = await (await serve(t)).connect();
  const other = path.join(dir, 'other.vhdx');
  assert.equal(run('mkdisk', 'blank', '64', other).ok, true);
  for (const [name, make] of [
    ['root.vhdx', (to) => run('mkdisk', 'child', other, to)],
    ['root.vhdx', (to) => run('mkdisk', 'blank', '64', to)],
    ['data.vhdx', (to) => run('mkdisk', 'child', path.join(pc.image, 'root.vhdx'), to)],
    ['swap.vhdx', (to) => fs.writeFileSync(to, 'disk')],
    ['swap.vhdx', (to) => { run('mkdisk', 'blank', '64', to); fs.chmodSync(to, 0o444); }],
  ]) {
    const file = path.join(pc.dir, name);
    fs.renameSync(file, `${file}.good`);
    make(file);
    const answer = await client.ask('create', pc);
    assert.equal(answer.error, 'bad-file', answer.detail);
    assert.ok(answer.detail.includes(file), answer.detail);
    fs.chmodSync(file, 0o666);
    fs.rmSync(file);
    fs.renameSync(`${file}.good`, file);
  }

  // Nobody may be able to change the image while a PC uses it.
  const image = path.join(pc.image, 'root.vhdx');
  const writer = fs.openSync(image, 'r+');
  const answer = await client.ask('create', pc);
  fs.closeSync(writer);
  assert.equal(answer.error, 'bad-file', answer.detail);
  assert.ok(answer.detail.includes(image), answer.detail);
});

test('a graphics card that hangs three times in a minute, or six times in ten minutes, ends the PC', { skip: !windows }, () => {
  const program = path.join(dir, 'hang-test.exe');
  compile(program, path.join(__dirname, 'gpu-hang-test.cs'), '/main:FastCompute.GpuVm.HangTest');
  const { status, stderr } = spawnSync(program, { encoding: 'utf8', windowsHide: true });
  assert.equal(status, 0, stderr);
});

test('requests that could reach other files or change how a PC starts are refused', { skip: !windows }, async (t) => {
  const pc = makePc();
  const client = await (await serve(t)).connect();
  const error = async (change) => (await client.ask('create', { ...pc, ...change })).error;
  assert.equal(await error({ dir: 'C:\\Windows' }), 'bad-request');
  assert.equal(await error({ dir: `${pc.dir}\\..\\..\\..\\..\\Temp` }), 'bad-request');
  assert.equal(await error({ dir: pc.dir.replaceAll('\\', '/') }), 'bad-request');
  assert.equal(await error({ vm: '00000000-0000-0000-0000-000000000000' }), 'bad-request');
  assert.equal(await error({ cores: 4096 }), 'bad-request');
  assert.equal(await error({ ramMb: Math.ceil(os.totalmem() / 2 ** 30) * 1024 }), 'bad-request', 'Windows needs some memory too');
  assert.equal(await error({ gpu: 'yes' }), 'bad-request');
  assert.equal(await error({ lab: {} }), 'bad-request');
  for (const without of ['serial', ['gpu'], ['serial', null], { serial: true }]) {
    assert.equal(await error({ without }), 'bad-request', JSON.stringify(without));
  }
  assert.equal((await client.ask('relay', { vm: VM })).error, 'bad-request');
  assert.equal((await client.ask('stop', { vm: VM, graceMs: 0 })).error, 'not-found');

  const link = path.join(dir, 'link');
  fs.symlinkSync(pc.dir, link, 'junction');
  assert.equal(await error({ dir: link }), 'bad-file');
  fs.appendFileSync(path.join(pc.image, 'vmlinuz'), 'x');
  const changed = await client.ask('create', pc);
  assert.equal(changed.error, 'bad-file');
  assert.match(changed.detail, /vmlinuz/);
  assert.deepEqual((await client.ask('list')).vms, []);
  assert.deepEqual(client.events, []);
});

test('without administrator rights Windows refuses the PC, and file access is taken back', { skip: !windows }, async (t) => {
  if (probe.elevated || probe.hcs !== 'running') return t.skip('needs a normal user and Windows virtualization');
  const pc = makePc();
  const files = [path.join(pc.image, 'vmlinuz'), path.join(pc.dir, 'root.vhdx')];
  const access = () => files.map((f) => execFileSync('icacls.exe', [f], { encoding: 'utf8', windowsHide: true }));
  const before = access();
  const client = await (await serve(t)).connect();
  await client.ask('hello', { log: true });
  const answer = await client.ask('create', pc);
  assert.equal(answer.error, 'hcs-denied', answer.detail);
  assert.deepEqual(access(), before);
  assert.equal((await client.ask('create', { ...pc, without: ['serial'] })).error, 'hcs-denied');

  const [vm, less] = client.events.filter((e) => e.text?.startsWith('document ')).map((e) => JSON.parse(e.text.slice(9)).VirtualMachine);
  assert.equal(vm.Chipset.LinuxKernelDirect.KernelCmdLine, 'root=/dev/sda ro console=ttyS0', 'GPU words from the image file are not trusted');
  assert.equal(less.Chipset.LinuxKernelDirect.KernelCmdLine, 'root=/dev/sda ro');
  assert.deepEqual(Object.keys(less.Devices).sort(), ['HvSocket', 'Plan9', 'Scsi'], 'no serial line');
  assert.deepEqual(Object.keys(vm.Devices).sort(), ['ComPorts', 'HvSocket', 'Plan9', 'Scsi'], 'no network card');
  const calls = vm.Devices.HvSocket.HvSocketConfig;
  assert.equal(calls.DefaultBindSecurityDescriptor, 'D:P(A;;FA;;;SY)(A;;FA;;;BA)', 'no program of the user may wait for calls from the PC');
  assert.equal(calls.DefaultConnectSecurityDescriptor, `D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${sid})`);
  assert.equal(vm.Devices.Scsi[0].Attachments[3].ReadOnly, true);
  assert.equal(vm.ComputeTopology.Gpu, undefined);
  assert.ok(client.events.every((e) => e.event === 'log'), 'no "exit" for a PC that never started');
});

test('a PC gets Microsoft\'s files from the helper\'s own folder, and nothing else that lies beside them', { skip: !windows }, async (t) => {
  const real = ['v2', 'v1'].map((v) => path.join(process.env.LOCALAPPDATA, 'FastCompute', 'images', `fc-ubuntu2604-gpu-${v}`, 'wsl-lib')).find(fs.existsSync);
  if (probe.elevated || probe.hcs !== 'running' || !probe.gpus.length || !real) return t.skip('needs a normal user, a graphics card and the GPU image');
  const names = ['libd3d12.so', 'libd3d12core.so', 'libdxcore.so'];
  const pc = { ...makePc(), gpu: true, lab: { gpuWhen: 'document', sharesWhen: 'document' } };
  const given = path.join(pc.image, 'wsl-lib');
  const own = path.join(dir, 'wsl-lib');
  for (const folder of [given, own]) fs.mkdirSync(folder);
  for (const name of names) fs.copyFileSync(path.join(real, name), path.join(given, name));
  fs.writeFileSync(path.join(given, 'libextra.so'), 'extra');
  fs.symlinkSync(pc.dir, path.join(given, 'elsewhere'), 'junction');
  fs.writeFileSync(path.join(own, names[2]), 'half written');

  const client = await (await serve(t, { lab: true })).connect();
  await client.ask('hello', { log: true });
  assert.equal((await client.ask('create', pc)).error, 'hcs-denied');
  assert.equal((await client.ask('create', { ...pc, without: ['vendor'] })).error, 'hcs-denied');
  const [vm, less] = client.events.filter((e) => e.text?.startsWith('document ')).map((e) => JSON.parse(e.text.slice(9)).VirtualMachine);
  assert.equal(vm.ComputeTopology.Gpu.AllowVendorExtension, true);
  vm.ComputeTopology.Gpu.AllowVendorExtension = false;
  assert.deepEqual(less, vm, 'only the commands of the card\'s maker are left out');
  assert.equal(vm.Devices.Plan9.Shares.find((share) => share.Name === 'fclib').Path, own);
  assert.deepEqual(fs.readdirSync(own).sort(), names);
  for (const name of names) assert.ok(fs.readFileSync(path.join(own, name)).equals(fs.readFileSync(path.join(real, name))), name);
});

test('the Windows service: only an administrator can set it up, and everyone can ask if it is there', { skip: !windows }, (t) => {
  const nobody = 'S-1-5-21-1-2-3-1001';
  assert.deepEqual(run('service', 'status', '--sid', nobody), { code: 0, ok: true, installed: false, running: false, version: 0 });
  assert.equal(run('service', 'status', '--sid', 'S-1-5-18').error, 'bad-request', 'never a service for Windows itself');
  assert.equal(run('service', 'run', '--sid', nobody).error, 'bad-request', 'only Windows starts it');
  if (probe.elevated) return t.skip('the rest needs a normal user');
  for (const action of ['install', 'remove']) {
    const answer = run('service', action, '--sid', nobody);
    assert.equal(answer.error, 'not-admin');
    assert.equal(answer.code, 1);
  }
});
