'use strict';
// A rented PC with the host's graphics card in it (engine/vm/hcs-pc.js) and how host.js uses it. Nothing here needs
// administrator rights or starts a real PC: a real named pipe stands in for `fc-gpu-vm.exe serve`, a small Node program
// for its mkdisk and relay commands, and engine/roles/fake-minipc.js is the PC that answers SSH.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { duplexPair } = require('node:stream');
const { setTimeout: wait } = require('node:timers/promises');
const { Client, Server } = require('ssh2');
const { Engine } = require('../engine/engine');
const { HostRole } = require('../engine/roles/host');
const { RenterRole } = require('../engine/roles/renter');
const { FakeMiniPC } = require('../engine/roles/fake-minipc');
const { newSshKey } = require('../engine/identity');
const { readStatus } = require('../engine/net/secure-channel');
const { GPU_PC_HUNG: HUNG } = require('../engine/roles/common');
const { appDataDir } = require('../engine/vm/paths');
const gpuService = require('../engine/vm/gpu-service');
const hcs = require('../engine/vm/hcs-pc');
const minipc = require('../engine/vm/minipc');

const { HcsPC, GpuVmHelper, preflight } = hcs;
const LIMIT = { timeout: 90_000, skip: process.platform !== 'win32' && 'Windows only' };
const CARD = 'Test Arc Graphics';

// Test data lives under %LOCALAPPDATA%\FastCompute\test, never in the OneDrive-synced repo.
fs.mkdirSync(path.join(appDataDir(), 'test'), { recursive: true });
const base = fs.mkdtempSync(path.join(appDataDir(), 'test', 'hcs-pc-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const key = newSshKey('renter');
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

// The commands of fc-gpu-vm.exe that need no administrator. Runs as its own program (its text is written to a file).
function fakeExe() {
  const fs = require('node:fs');
  const net = require('node:net');
  const path = require('node:path');
  const [command, ...args] = process.argv.slice(2);
  const say = (o) => fs.writeSync(1, `${JSON.stringify(o)}\n`);
  if (command === 'mkdisk') {
    const [kind, from, to] = args;
    const refuse = (error) => { say({ ok: false, error, detail: 'test' }); process.exit(1); };
    if (fs.existsSync(to)) refuse('already-exists');
    if (fs.existsSync(path.join(__dirname, 'disk-full')) && to.includes('data')) {
      fs.writeFileSync(to, 'half a disk');
      refuse('failed');
    }
    fs.writeFileSync(to, kind === 'seed' ? fs.readFileSync(from) : `${kind} ${from} ${process.hrtime.bigint()}`);
    say({ ok: true });
    return;
  }
  const ports = JSON.parse(fs.readFileSync(path.join(__dirname, 'guests.json'), 'utf8'));
  const server = net.createServer((client) => {
    const guest = net.connect(ports[args[1]], '127.0.0.1');
    client.on('error', () => guest.destroy());
    guest.on('error', () => client.destroy());
    client.pipe(guest).pipe(client);
  });
  server.listen(0, '127.0.0.1', () => {
    fs.appendFileSync(path.join(__dirname, 'relays.log'), `${process.pid}\n`);
    say({ ok: true, listen: server.address().port });
  });
  process.stdin.on('end', () => process.exit(0)).resume();
}

// `fc-gpu-vm.exe serve`: PCs belong to their connection and end with it, and it answers the next connection only after
// that. `on` replaces what it does for a request.
class FakeHelper {
  constructor(dir, pipe = `fc-test-${crypto.randomUUID()}`) {
    this.dir = dir;
    this.pipe = pipe;
    this.on = {};
    this.asked = []; // every request, in order
    this.running = new Map(); // vm -> { guest, runtimeId, end(kind, detail, reason) }
    this.socks = new Set();
    this.started = Date.now() - 3600_000;
    this.slow = null; // Windows ends PCs only after this promise (slowEnd)
    this.ending = null; // the PCs of a lost connection
    this.server = net.createServer((sock) => this.serve(sock));
  }

  async listen() {
    this.server.listen(`\\\\.\\pipe\\${this.pipe}`);
    await once(this.server, 'listening');
  }

  serve(sock) {
    const mine = new Set();
    const send = (o) => { if (sock.writable) sock.write(`${JSON.stringify(o)}\n`); };
    let text = '';
    this.socks.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => {
      this.socks.delete(sock);
      if (!mine.size) return;
      this.ending = Promise.resolve(this.slow).then(() => { for (const vm of mine) this.running.get(vm)?.end('ForcedExit'); });
    });
    sock.on('data', async (d) => {
      const lines = (text + d).split('\n');
      text = lines.pop();
      for (const line of lines) {
        const ask = JSON.parse(line);
        this.asked.push(ask);
        const reply = await (this.on[ask.op] || this[ask.op]).call(this, ask, { send, mine, sock });
        if (reply) send({ id: ask.id, ok: !reply.error, ...reply });
      }
    });
  }

  async hello() {
    await this.ending;
    return { version: 2, elevated: true, started: this.started, gpus: [{ name: CARD, linuxLibs: 3 }], lxss: 4 };
  }

  list(_, { mine }) {
    return { vms: [...mine].filter((vm) => this.running.has(vm)).map((vm) => ({ vm })) };
  }

  async create(ask, { send, mine }) {
    const guest = new FakeMiniPC({ id: ask.vm, renterKey: key.public });
    const runtimeId = crypto.randomUUID();
    await guest.start();
    fs.writeFileSync(path.join(this.dir, 'guests.json'), JSON.stringify({ [runtimeId]: guest.sshPort }));
    mine.add(ask.vm);
    const end = (kind, detail = '', reason) => {
      if (!this.running.delete(ask.vm)) return;
      guest.stop();
      send({ event: 'exit', vm: ask.vm, kind, detail, reason });
    };
    this.running.set(ask.vm, { guest, runtimeId, end });
    return { runtimeId, gpu: { mode: 'mirror', names: [CARD] } };
  }

  // Like the real one: the 'exit' event comes before the answer.
  stop({ vm }) {
    this.running.get(vm).end('GracefulExit');
    return { kind: 'GracefulExit' };
  }

  async kill({ vm }) {
    await this.slow;
    this.running.get(vm)?.end('ForcedExit');
    return { kind: 'ForcedExit' };
  }

  /** Windows needs longer to end a PC, until release() (or the end of the test). */
  slowEnd() {
    this.slow = new Promise((r) => { this.release = r; });
  }

  stats() {
    return { cpuSeconds: 1.5, ramGb: 1.25 };
  }

  count(op) {
    return this.asked.filter((a) => a.op === op).length;
  }

  drop() {
    for (const sock of this.socks) sock.destroy();
  }

  async close() {
    this.drop();
    await new Promise((r) => this.server.close(r));
  }
}

function makeImage(dir, version) {
  const files = { vmlinuz: `kernel ${version}`, 'initrd.img': `initrd ${version}`, 'root.vhdx': `ubuntu ${version}` };
  fs.mkdirSync(path.join(dir, 'wsl-lib'), { recursive: true });
  for (const lib of ['libd3d12.so', 'libd3d12core.so', 'libdxcore.so']) fs.writeFileSync(path.join(dir, 'wsl-lib', lib), lib);
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
  fs.writeFileSync(path.join(dir, 'image.json'), JSON.stringify({
    sha256: { vmlinuz: sha(files.vmlinuz), initrd: sha(files['initrd.img']), root: sha(files['root.vhdx']) },
  }));
}

async function setUp(t, pipe) {
  const dir = fs.mkdtempSync(path.join(base, 'pc-'));
  const image = path.join(dir, 'image');
  const script = path.join(dir, 'exe.js');
  fs.writeFileSync(script, `(${fakeExe})();\n`);
  makeImage(image, 'one');
  const helper = new FakeHelper(dir, pipe);
  await helper.listen();
  const where = { pipe: helper.pipe, exe: process.execPath, args: [script], retryMs: 50 };
  const pcs = [];
  const log = [];
  t.after(async () => {
    helper.release?.();
    for (const pc of pcs) await pc.stop({ timeoutMs: 2000 }).catch(() => {});
    await helper.close();
  });
  return {
    dir, image, script, helper, where, log, pcs,
    make(options) {
      const pc = new HcsPC({
        id: 'pc-1', dir: path.join(dir, 'pc'), cores: 2, ramGb: 3, diskGb: 5, renterKey: key.public, fcnetKey: key.public,
        bootTimeoutMs: 20_000, log: (l) => log.push(l), image, helper: where, ...options,
      });
      pcs.push(pc);
      return pc;
    },
    relays() {
      const file = path.join(dir, 'relays.log');
      const pids = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(Number) : [];
      return { started: pids.length, alive: pids.filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } }) };
    },
    nothingLeft() {
      assert.equal(helper.running.size, 0, 'no PC may be left');
      assert.deepEqual(this.relays().alive, [], 'no relay may be left');
    },
  };
}

async function say(port, command) {
  const client = new Client();
  client.on('error', () => {});
  client.connect({ host: '127.0.0.1', port, username: 'fc', privateKey: key.private });
  await once(client, 'ready');
  const text = await new Promise((resolve, reject) => client.exec(command, (err, ch) => {
    if (err) return reject(err);
    let out = '';
    ch.on('data', (d) => { out += d; }).on('close', () => resolve(out));
  }));
  client.end();
  return text;
}

async function until(what, ready) {
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`waited too long for: ${what}`);
}

test('helper: answers in any order, a broken line is skipped, a lost pipe fails every open request and nothing else', LIMIT, async (t) => {
  const { helper } = await setUp(t);
  const later = [];
  helper.on.stats = ({ id, vm }, { sock }) => {
    later.unshift(`{"id":${id},"ok":true,"vm":"${vm}"}\n`);
    if (later.length === 3) sock.write(`not json\n[]\n{"id":999,"ok":true}\n${later.join('')}`);
  };
  const conn = new GpuVmHelper({ pipe: helper.pipe });
  assert.equal((await conn.connect()).version, 2);
  const replies = await Promise.all(['a', 'b', 'c'].map((vm) => conn.request('stats', { vm })));
  assert.deepEqual(replies.map((r) => r.vm), ['a', 'b', 'c']);
  await assert.rejects(conn.request('stats', {}, 50), { code: 'timeout' });

  // Writing into a pipe the helper has just closed raises EPIPE on the socket: without a listener the engine would end.
  helper.drop();
  const open = Array.from({ length: 5 }, () => conn.request('stats'));
  for (const r of await Promise.allSettled(open)) assert.equal(r.reason?.code, 'helper-closed');
  await assert.rejects(conn.request('stats'), { code: 'helper-closed' });

  helper.on.stats = (_, { sock }) => { sock.write('x'.repeat((1 << 20) + 10)); };
  const second = new GpuVmHelper({ pipe: helper.pipe });
  await second.connect();
  await assert.rejects(second.request('stats'), { code: 'helper-closed' });
  let drops = 2;
  helper.on.hello = (_, { sock }) => (drops-- > 0 ? void sock.destroy() : helper.hello());
  assert.equal((await new GpuVmHelper({ pipe: helper.pipe }).connect()).version, 2, 'a dropped first connection is tried again');
  drops = 3;
  await assert.rejects(new GpuVmHelper({ pipe: helper.pipe }).connect(), { code: 'helper-closed' });
  assert.equal(drops, 0);
  helper.on.hello = () => ({ version: 1, gpus: [] });
  await assert.rejects(new GpuVmHelper({ pipe: helper.pipe }).connect(), { code: 'helper-version' });
  await assert.rejects(new GpuVmHelper({ pipe: `fc-test-${crypto.randomUUID()}` }).connect(), { code: 'helper-missing' });
});

test('a GPU PC starts, takes the renter over SSH and stops cleanly; later starts keep its data disk', LIMIT, async (t) => {
  const s = await setUp(t);
  const pc = s.make();
  const exits = [];
  pc.on('exit', (code) => exits.push(code));
  await pc.start();
  assert.equal(pc.state, 'running');
  assert.equal(pc.gpu.name, CARD);
  assert.equal(await say(pc.sshPort, 'hello'), 'pretend: hello\n');
  const { vm: firstId, id: _, ...spec } = s.helper.asked.find((a) => a.op === 'create');
  assert.deepEqual(spec, { op: 'create', dir: pc.dir, image: s.image, cores: 2, ramMb: 3072, gpu: true });
  assert.deepEqual(await pc.stats(), { cpuSeconds: 1.5, ramGb: 1.25, diskGb: 0 });
  await pc.stop();
  assert.equal(pc.state, 'stopped');
  assert.equal(pc.lastStopGraceful, true);
  assert.deepEqual(exits, [0]);
  assert.equal(s.helper.count('kill'), 0);
  s.nothingLeft();

  const disks = () => Object.fromEntries(['root', 'data', 'swap'].map((n) => [n, fs.readFileSync(path.join(pc.dir, `${n}.vhdx`), 'utf8')]));
  const first = disks();
  assert.ok(first.root.startsWith(`child ${path.join(s.image, 'root.vhdx')} `));
  assert.match(first.data, /^blank 5120 /);
  assert.match(first.swap, /^blank 3072 /);
  assert.ok(fs.readFileSync(path.join(pc.dir, 'seed.vhd')).includes(key.public.split(' ')[1]));
  const pin = path.join(pc.dir, 'hostkey.pin');
  fs.writeFileSync(pin, 'pin');

  const again = s.make({ diskGb: 9 });
  await again.start();
  await again.stop();
  const second = disks();
  assert.equal(second.data, first.data);
  assert.equal(second.root, first.root);
  assert.notEqual(second.swap, first.swap);
  assert.ok(fs.existsSync(pin));
  assert.notEqual(s.helper.asked.filter((a) => a.op === 'create')[1].vm, firstId);

  makeImage(s.image, 'two point zero');
  const updated = s.make();
  await updated.start();
  await updated.stop();
  assert.equal(disks().data, first.data, 'a new Ubuntu never costs the renter their files');
  assert.notEqual(disks().root, first.root);
  assert.ok(!fs.existsSync(pin), 'the new root has another SSH host key');
  s.nothingLeft();
});

test('no graphics card for it: the PC does not start, says why and leaves nothing behind', LIMIT, async (t) => {
  const s = await setUp(t);
  assert.deepEqual(await preflight({ helper: s.where, image: s.image }),
    { ok: true, gpu: { name: CARD, vendor: undefined, device: undefined, driver: undefined }, reason: '' });
  const fails = async (code) => {
    await assert.rejects(s.make().start(), { code, noCard: true });
    s.nothingLeft();
  };
  s.helper.on.create = () => ({ error: 'no-gpu', detail: 'C:\\secret\\path' });
  await fails('no-gpu');
  s.helper.on.create = async (...args) => ({ ...await s.helper.create(...args), gpu: null });
  await fails('gpu-missing');
  assert.equal(s.relays().started, 0);
  const made = s.helper.count('create');
  s.helper.on.hello = () => ({ version: 2, gpus: [{ name: 'Old card', linuxLibs: 0 }], lxss: 0 });
  await fails('no-gpu');
  assert.equal(s.helper.count('create'), made);

  const reason = async (opts) => (await preflight({ helper: s.where, image: s.image, ...opts })).reason;
  assert.equal(await reason(), 'This PC has no graphics card with Linux drivers that a rented PC can use.');
  delete s.helper.on.hello;
  assert.match(await reason({ release: '10.0.19041' }), /needs Windows 10 21H2 or newer/);
  assert.match(await reason({ helper: { ...s.where, exe: path.join(s.dir, 'none.exe') } }), /helper is not on this PC/);
  fs.appendFileSync(path.join(s.image, 'initrd.img'), '!');
  assert.match(await reason(), /damaged/);
  fs.rmSync(path.join(s.image, 'root.vhdx'));
  makeImage(s.image, 'three');
  fs.rmSync(path.join(s.image, 'image.json'));
  assert.match(await reason(), /not ready on this PC/);
});

test('on the pipe of our Windows service, a PC starts only while Windows says that this service runs', LIMIT, async (t) => {
  const s = await setUp(t, `FastCompute.Gpu.test-${crypto.randomUUID()}`);
  const runs = { installed: true, running: true, version: 2, current: true };
  const stopped = { ...runs, running: false };
  let says;
  t.mock.method(gpuService, 'status', async () => says.shift());
  const runningFile = path.join(s.dir, 'running.json');
  const fails = async (code, answers, pipe = s.where.pipe) => {
    says = answers;
    await assert.rejects(s.make({ runningFile, helper: { ...s.where, pipe } }).start(), { code, noCard: true });
    assert.ok(!fs.existsSync(runningFile), 'no PC runs');
    s.nothingLeft();
  };
  await fails('helper-missing', [stopped]);
  await fails('helper-missing', [runs, stopped]); // (another program said hello)
  await fails('helper-version', [{ ...runs, version: 0, current: false }]);
  await fails('helper-missing', [runs], `${s.where.pipe}-none`);
  assert.equal(s.helper.count('create'), 0);
  s.helper.on.create = () => ({ error: 'no-gpu' });
  await fails('no-gpu', [runs, runs]);

  delete s.helper.on.create;
  says = [runs, runs];
  const pc = s.make({ runningFile });
  await pc.start();
  assert.equal(await say(pc.sshPort, 'hello'), 'pretend: hello\n');
  assert.ok(fs.existsSync(runningFile));
  await (await setUp(t)).make().start(); // (another pipe: a test or a trial, which has no service)
});

test('the helper goes away while the PC runs: like a crash, and the PC can start again', LIMIT, async (t) => {
  const s = await setUp(t);
  const pc = s.make();
  await pc.start();
  const exit = once(pc, 'exit');
  s.helper.drop();
  assert.deepEqual(await exit, [1]);
  assert.equal(pc.state, 'error');
  s.nothingLeft();

  await pc.start();
  assert.equal(await say(pc.sshPort, 'back'), 'pretend: back\n');
  const crash = once(pc, 'exit');
  [...s.helper.running.values()][0].end('UnexpectedExit', 'It crashed');
  assert.deepEqual(await crash, [1]);
  assert.equal(pc.state, 'error');

  await pc.start();
  const off = once(pc, 'exit');
  [...s.helper.running.values()][0].end('GracefulExit');
  assert.deepEqual(await off, [0], 'the renter turned it off from inside');
  assert.equal(pc.state, 'stopped');
  s.nothingLeft();
});

test('a PC counts as running until the helper has really ended it', LIMIT, async (t) => {
  const s = await setUp(t);
  const pc = s.make();
  const exits = [];
  pc.on('exit', (code) => exits.push(code));
  const stillThere = () => {
    assert.equal(s.helper.running.size, 1);
    assert.deepEqual(exits.splice(0), [], 'Windows is still ending it');
    assert.ok(pc.pid);
    assert.equal(pc.state, 'stopping');
  };

  // It ignores its power button and is ended by force.
  s.helper.slowEnd();
  s.helper.on.stop = () => {};
  await pc.start();
  const forced = pc.stop({ timeoutMs: 100 });
  await until('the order to end it', () => s.helper.count('kill') === 1);
  await wait(5500);
  stillThere();
  s.helper.release();
  await forced;
  assert.deepEqual(exits.splice(0), [1]);
  s.nothingLeft();

  // The connection breaks, and stop() comes while the helper ends the PC.
  await pc.start();
  s.helper.slowEnd();
  s.helper.drop();
  const stopped = pc.stop();
  await wait(300);
  stillThere();
  s.helper.release();
  await stopped;
  assert.deepEqual(exits, [1]);
  assert.equal(pc.state, 'stopped');
  assert.equal(pc.lastStopGraceful, false);
  s.nothingLeft();
});

test('nobody can say that the PC is gone: it counts as gone after a time limit', LIMIT, async (t) => {
  const s = await setUp(t);
  const lost = async (goneMs, lose) => {
    const pc = s.make({ helper: { ...s.where, goneMs } });
    await pc.start();
    const exit = once(pc, 'exit');
    const from = Date.now();
    await lose();
    assert.deepEqual(await exit, [1]);
    return Date.now() - from;
  };
  const noProof = () => s.log.some((l) => l.includes('did not say that the PC is gone'));

  // The helper is gone, and a new one knows nothing of the PC: Windows gets some time to end it.
  const took = await lost(6000, async () => {
    await s.helper.close();
    await wait(200);
    await s.helper.listen();
  });
  assert.ok(took >= 2000, `after ${took} ms`);
  // The same with a new helper that came so fast that nobody missed the old one. Only the one that had the PC is sure at once.
  assert.ok(await lost(6000, () => s.helper.drop()) < 2000);
  const next = await lost(6000, () => {
    s.helper.started = Date.now();
    s.helper.drop();
  });
  assert.ok(next >= 1900, `after ${next} ms`);
  assert.ok(!noProof());

  // The helper hangs.
  assert.ok(await lost(600, () => {
    s.helper.slowEnd();
    s.helper.drop();
  }) >= 600);
  assert.ok(noProof());
});

test('the SSH relay stops while the PC runs: a new one takes over', LIMIT, async (t) => {
  const s = await setUp(t);
  const pc = s.make();
  await pc.start();
  const old = pc.sshPort;
  process.kill(s.relays().alive[0]);
  await until('a new relay', () => pc.sshPort !== old);
  assert.equal(pc.state, 'running');
  assert.equal(await say(pc.sshPort, 'again'), 'pretend: again\n');
  await pc.stop();
  s.nothingLeft();
});

test('stop: ends a PC that ignores its power button, and one that is still starting', LIMIT, async (t) => {
  const s = await setUp(t);
  const deaf = s.make();
  s.helper.on.stop = () => {};
  await deaf.start();
  await deaf.stop({ timeoutMs: 200 });
  assert.equal(deaf.state, 'stopped');
  assert.equal(deaf.lastStopGraceful, false);
  assert.equal(s.helper.count('kill'), 1);
  s.nothingLeft();

  const stopWhile = async (what, ready) => {
    const pc = s.make();
    const start = assert.rejects(pc.start(), /aborted by stop/);
    await until(what, ready);
    await pc.stop();
    s.nothingLeft();
    await start;
    assert.equal(pc.state, 'stopped');
  };
  const creates = s.helper.count('create');
  s.helper.on.create = async (...args) => { await s.helper.create(...args); }; // never answers
  await stopWhile('the helper to make it', () => s.helper.count('create') > creates && s.helper.running.size);
  s.helper.on.create = async (...args) => {
    const made = await s.helper.create(...args);
    await s.helper.running.get(args[0].vm).guest.stop(); // no SSH yet
    return made;
  };
  const relays = s.relays().started;
  await stopWhile('its SSH relay', () => s.relays().started > relays);
});

test('disks: half a disk never counts as the data disk; destroy() deletes only its own files; no backup copies', LIMIT, async (t) => {
  const s = await setUp(t);
  const full = path.join(s.dir, 'disk-full');
  const pc = s.make();
  const data = path.join(pc.dir, 'data.vhdx');
  fs.writeFileSync(full, '');
  await assert.rejects(pc.start(), { code: 'failed' });
  assert.ok(!fs.existsSync(data));
  fs.rmSync(full);
  await pc.start();
  assert.match(fs.readFileSync(data, 'utf8'), /^blank 5120 /);

  await assert.rejects(pc.backupDataDisk('x'), /no backup copies yet/);
  assert.throws(() => s.make({ restoreDataDisk: 'x' }), /no backup copies yet/);

  const foreign = path.join(pc.dir, 'holiday.jpg');
  fs.writeFileSync(foreign, 'mine');
  await pc.destroy();
  assert.deepEqual(fs.readdirSync(pc.dir), ['holiday.jpg']);
  s.nothingLeft();

  fs.writeFileSync(path.join(pc.dir, 'minipc.json'), JSON.stringify({ id: 'another-pc' }));
  fs.writeFileSync(data, 'their files');
  await assert.rejects(pc.start(), /belongs to another mini-PC/);
  await pc.destroy();
  assert.equal(fs.readFileSync(data, 'utf8'), 'their files');
});

test('internet: a GPU PC gets the renter\'s internet like every PC, only while it has the same SSH key', LIMIT, async (t) => {
  const s = await setUp(t);
  const guest = (hostKey) => new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => (ctx.username === 'fcnet' && ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('ready', () => client.on('request', (accept, reject, name) => (name === 'tcpip-forward' ? accept?.() : reject?.())));
  });
  const pc = s.make();
  await pc.start();
  const { runtimeId } = [...s.helper.running.values()][0];
  const at = async (hostKey) => {
    const server = guest(hostKey);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    fs.writeFileSync(path.join(s.dir, 'guests.json'), JSON.stringify({ [runtimeId]: server.address().port }));
    const old = pc.sshPort;
    process.kill(s.relays().alive[0]); // the next relay leads to this server
    await until('a new relay', () => pc.sshPort !== old);
  };
  const enable = () => pc.enableInternet({ proxyPort: 9, fcnetPrivateKey: key.private });
  await at(newSshKey('guest').private);
  await enable();
  const pin = path.join(pc.dir, 'hostkey.pin');
  assert.ok(fs.existsSync(pin));
  await pc.disableInternet();
  await at(newSshKey('impostor').private);
  await assert.rejects(enable(), /does not match the pinned key/);
  await pc.stop();
  s.nothingLeft();
});

// ---------------------------------------------------------------------------- engine/roles/host.js

const BACKEND = 'hcs-gpu-v1';

function makeHost(t, config, dir = fs.mkdtempSync(path.join(base, 'host-'))) {
  const prices = { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 };
  const row = {
    rental_id: 'p', kind: 'minipc', purpose: 'minipc', role: 'main', offer_id: 'pc', epoch: 2, state: 'starting', pay_with: 'platform',
    spec: { cores: 4, ram_gb: 4, disk_gb: 20 }, edition: 'desktop', backup: false, prices, standby: null,
    renter_pubkey: 'renter', renter_name: 'Friend', main: { online: true, pubkey: 'host', alias: 'A', address: { onion: 'a.onion' } },
  };
  const offer = { id: 'pc', kind: 'minipc', share_as: 'pc', friend_only: true, active: true, friend_name: 'Friend', prices };
  const card = { id: 'card', kind: 'gpu', share_as: 'pc', friend_only: true, active: true, friend_name: 'Friend' };
  const host = new HostRole({
    log() {},
    emit() {},
    config: { packaged: true, hcsGpuPipe: 'none', hcsGpuHelper: 'none', hcsGpuImage: 'none', ...config },
    hub: { mode: 'hub', url: 'wss://hub.example' },
    transportMode: 'tor',
    machine: { accel: 'whpx' },
    identity: { device: { public: 'host' } },
    profile: {
      path: (...p) => path.join(dir, ...p),
      settings: { sharing: { gpu: { enabled: true, shareMode: 'friend' }, minipc: { enabled: true, shareMode: 'friend' } } },
    },
    sync: { offers: [offer, card] },
  });
  host.started = true;
  host.baseImage = { state: 'ready', progress: 100, text: '' };
  host.desktops.ubuntu2604.state = 'ready';
  host.hosting = [row];
  t.after(async () => {
    for (const e of host.vms.values()) await host.stopVm(e);
  });
  const graphics = { backend: BACKEND, pc: 'p', epoch: 2, offer: 'pc', host: 'A', hostKey: 'host', renterKey: 'renter' };
  const rent = ({ pc = row, os = 'ubuntu2604', edition = 'desktop', binding = graphics } = {}) => host.vmEntry(pc, key.public, os, edition, binding);
  return { host, dir, row, offer, card, graphics, rent };
}

// The same host with its PC and its card open to everyone. rental(): a stranger's PC, whose renter rents the card for it too.
function openHost(t, config, dir) {
  const h = makeHost(t, config, dir);
  Object.assign(h.host.engine, { gpuPcRules: { everyone: true }, cardForAllOk: () => true });
  Object.assign(h.host.sharing, { gpu: { enabled: true }, minipc: { enabled: true, cardForAll: true } });
  h.offer.friend_only = h.card.friend_only = false;
  const safe = { ok: true, problem: null, text: null };
  Object.assign(h.host.gpuPcs, { safe, service: { ...h.host.gpuPcs.service, strangerSafety: async () => safe } });
  const rental = (id, key = 'renter', name = 'Friend') => {
    const pc = { ...h.row, rental_id: id, renter_pubkey: key, renter_name: name };
    h.host.hosting = [pc, { rental_id: 'g', kind: 'gpu', card_pc: id, offer_id: 'card', role: 'main', state: 'active', renter_pubkey: key }];
    return { pc, binding: { ...h.graphics, pc: id, renterKey: key } };
  };
  const can = (...who) => {
    const { pc, binding } = rental(...who);
    return h.host.graphicsEligible(pc, binding, 'ubuntu2604');
  };
  return { ...h, rental, can };
}

// The PCs that host.js makes use the stand-in program and end with the test. Returns the options host.js gave them.
function hostPCs(t, s) {
  const made = [];
  t.mock.method(hcs, 'HcsPC', class extends HcsPC {
    constructor(options) {
      super({ ...options, helper: { ...options.helper, args: s.where.args, retryMs: s.where.retryMs } });
      made.push(options);
      s.pcs.push(this);
    }
  });
  return made;
}

// What the renter's app gets to read when it asks for its PC.
function connect(t, { host, row, graphics }) {
  const [stream, renter] = duplexPair();
  t.after(() => renter.destroy());
  host.serve(stream, row, { kind: 'ssh', sshKey: key.public, os: 'ubuntu2604', edition: 'desktop', graphics, progress: 1 });
  return readStatus(renter);
}

const IN_USE = 'This PC\'s graphics card is in use right now.';

test('host: only a free friend rental of an Ubuntu Desktop gets the graphics card, and only while this PC can give it', LIMIT, (t) => {
  t.mock.method(hcs, 'HcsPC', () => assert.fail('must not start'));
  const refused = (change = () => {}, options = {}, config = {}) => {
    const h = makeHost(t, config);
    change(h);
    assert.throws(() => h.rent(options), /can't give you its graphics card/, JSON.stringify([config, options, String(change)]));
    assert.equal(h.host.vms.size, 0);
  };
  refused(undefined, {}, { hcsGpuPipe: undefined }); // (then the real helper and image count, and they aren't checked yet)
  refused(({ host }) => { host.sharing.gpu.enabled = false; });
  refused(({ host }) => { host.sharing.minipc.shareMode = 'everyone'; });
  refused(({ card }) => { card.friend_name = 'Someone else'; });
  refused(({ host }) => { host.gpu = { busy: true }; });
  refused(({ host }) => { host.hosting.push({ rental_id: 'g', kind: 'gpu', state: 'active' }); });
  refused(({ row }) => { row.renter_name = 'Someone else'; });
  refused(({ offer }) => { offer.friend_only = false; });
  refused(({ offer }) => { offer.prices = { ...offer.prices, cpu_core_h: 1 }; });
  refused(({ row }) => { row.backup = true; });
  refused(({ row }) => { row.spec.ram_gb = 2; });
  refused(undefined, { os: 'ubuntu' });
  refused(undefined, { edition: 'server' });
  refused(undefined, { os: 'ubuntu2610' }); // (this PC has the card ready only for 26.04)
});

test('host: a GPU rental of Ubuntu 26.10 starts from its own image', LIMIT, async (t) => {
  const s = await setUp(t);
  const made = hostPCs(t, s);
  const { rent } = makeHost(t, { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: { ubuntu2604: 'none', ubuntu2610: s.image } });
  const e = rent({ os: 'ubuntu2610' });
  await e.booting;
  assert.deepEqual([e.state, e.os, made[0].image], ['running', 'ubuntu2610', s.image], e.text);
});

test('host: a GPU rental runs with the card, one at a time, and stops when the rental may not have it any more', LIMIT, async (t) => {
  const s = await setUp(t);
  const made = hostPCs(t, s);
  const { host, row, offer, graphics, rent } = makeHost(t, { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image });
  assert.equal(host.gpuPcMark(), 99);
  const e = rent();
  await e.booting;
  assert.equal(e.state, 'running', e.text);
  assert.equal(host.gpuPcs.state().state, 'busy');
  assert.equal(host.gpuPcMark(), 98);
  assert.equal(await say(e.vm.sshPort, 'hi'), 'pretend: hi\n');
  assert.equal(made[0].fcnetKey, key.public, 'it uses the renter\'s internet');
  assert.equal(made[0].checkGraphicsLease, undefined, 'or MiniPC would refuse internet');

  const other = { ...row, rental_id: 'q' };
  const asked = s.helper.count('hello');
  host.hosting = [row, other];
  assert.throws(() => rent({ pc: other, binding: { ...graphics, pc: 'q' } }), /graphics card is in use right now/);
  assert.equal(s.helper.count('hello'), asked, 'the helper is not asked again while it runs a PC');
  host.hosting = [row];

  offer.active = false;
  host.onSync({ hosting: [row] });
  await until('the PC to stop', () => !s.helper.running.size);
  assert.equal(e.state, 'error');
  await until('the relay to stop', () => !s.relays().alive.length);

  const disk = fs.readFileSync(path.join(e.vm.dir, 'data.vhdx'), 'utf8');
  offer.active = true;
  await until('the PC to be off', () => !e.vm.pid);
  const again = rent();
  await again.booting;
  assert.equal(again.state, 'running', again.text);
  assert.equal(fs.readFileSync(path.join(e.vm.dir, 'data.vhdx'), 'utf8'), disk, 'the renter\'s disk stays');
});

test('host: a PC that broke for good gives the card back, keeps its disks, and takes the card again when its renter is back', LIMIT, async (t) => {
  const s = await setUp(t);
  const made = hostPCs(t, s);
  const h = makeHost(t, { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image });
  const { host, dir, row, card, rent } = h;
  const e = rent();
  await e.booting;
  assert.equal(e.state, 'running', e.text);
  Object.assign(card, { active: false, friend_name: undefined }); // the offer of the card is off meanwhile
  const disk = () => fs.readFileSync(path.join(dir, 'vms', 'p', 'data.vhdx'), 'utf8');
  const files = disk();
  const crash = () => [...s.helper.running.values()][0].end('UnexpectedExit');

  crash();
  await until('the crash', () => e.state === 'booting');
  assert.equal(host.graphicsBusy(), true, 'it starts again by itself, with the card');
  await until('the restart', () => e.state === 'running');

  let changes = 0;
  host.on('ready-changed', () => { changes += 1; });
  e.restarts = 3;
  crash();
  await until('the last crash', () => e.state === 'error');
  host.onSync({ hosting: [row] });
  assert.equal(host.graphicsBusy(), false, 'the card is free again');
  assert.equal(host.gpuPcMark(), 99);
  assert.equal(changes, 1, 'the offer of the card goes on again');
  assert.equal(host.vms.get('p'), e, 'it is still the PC of this rental');

  host.hosting = [row, { rental_id: 'g', kind: 'gpu', state: 'active' }];
  assert.deepEqual(await connect(t, h), { ok: false, retry: false, message: IN_USE });
  assert.equal(made.length, 2);
  host.hosting = [row];
  const answer = connect(t, h);
  assert.equal(host.graphicsBusy(), true, 'the card is taken before anything else can have it');
  assert.equal((await answer).ok, true);
  assert.equal(e.state, 'running');
  assert.equal(disk(), files);
});

test('host: a PC that made the card stop answering again and again stays off, and both sides read why', LIMIT, async (t) => {
  const s = await setUp(t);
  const made = hostPCs(t, s);
  const hang = () => [...s.helper.running.values()][0].end('ForcedExit', 'Test Arc Graphics: 3 times in 60 s', 'gpu-hang');
  s.where.retryMs = 5000;
  for (const [n, when] of ['being made', 'starting', 'just started', 'running'].entries()) {
    const h = makeHost(t, { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image });
    const { host, row, rent } = h;
    host.address = { onion: 'a.onion' };
    s.helper.on.create = when === 'being made' ? () => ({ error: 'gpu-hang', detail: 'Test Arc Graphics: 3 times in 60 s' }) : undefined;
    // (Its first question comes when SSH answers. Without a relay to stop, the PC is gone at once.)
    s.helper.on.stats = when !== 'just started' ? undefined : async () => {
      process.kill(e.vm.pid);
      await until('the relay to stop', () => !s.relays().alive.length);
      await wait(200);
      hang();
    };
    const e = rent();
    if (when === 'starting') {
      await until('the PC', () => s.helper.running.size);
      hang();
    }
    await e.booting;
    if (when === 'running') {
      assert.equal(e.state, 'running', e.text);
      hang();
      await until('its end', () => e.state !== 'running');
    }
    assert.deepEqual([e.state, e.text], ['error', HUNG], when);
    assert.equal(host.statusFor('minipc').text, `A mini-PC has a problem: ${HUNG}`);
    assert.equal(host.graphicsBusy(), false, 'the card is free, so no new try comes by itself');

    host.hosting = [row, { rental_id: 'g', kind: 'gpu', state: 'active' }];
    assert.deepEqual(await connect(t, h), { ok: false, retry: false, message: HUNG }, 'also while something else has the card');
    host.hosting = [row];
    assert.deepEqual(await connect(t, h), { ok: false, retry: false, message: HUNG }, 'the renter\'s app asks again and again');
    assert.equal(made.length, n + 1);
    assert.equal(e.state, 'error');
  }
});

test('host: a stranger whose PC hung the card gets it back neither for that PC nor for a new one, for a week', LIMIT, async (t) => {
  const s = await setUp(t);
  hostPCs(t, s);
  s.helper.on.create = () => ({ error: 'gpu-hang', detail: 'Test Arc Graphics: 3 times in 60 s' });
  const config = { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image };
  const before = openHost(t, config);
  const e = before.rent(before.rental('p'));
  await e.booting;
  assert.equal(e.text, HUNG);

  const { host, dir, rental, can } = openHost(t, config, before.dir); // (the app started again)
  // The same PC, also in its last minutes after "not for everyone any more".
  const same = () => [undefined, new Date(Date.now() + 600_000).toISOString()].map((quit_at) => {
    const { pc, binding } = rental('p');
    host.sharing.minipc.cardForAll = !quit_at;
    return host.graphicsEligible({ ...pc, quit_at }, binding, 'ubuntu2604');
  });
  assert.deepEqual(same(), [false, false]);
  host.sharing.minipc.cardForAll = true;
  assert.equal(can('q'), false);
  assert.equal(can('q', 'renter', 'Renamed'), false);
  assert.equal(can('q', 'other PC', 'Friend'), false);
  assert.equal(can('q', 'other PC', 'Other'), true, 'nobody else is kept out');
  const friend = makeHost(t, config, dir);
  assert.equal(friend.host.graphicsEligible(friend.row, friend.graphics, 'ubuntu2604'), true, 'a friend can try again');

  const file = path.join(dir, 'gpu-pc-hung.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\b\d{13}\b/g, (at) => at - 8 * 86_400_000));
  assert.equal(can('q'), true, 'a week later');
  assert.deepEqual(same(), [true, true]);
});

test('host: only a stranger\'s PC goes without what strangers must not get, and a trial can leave it out for everyone', LIMIT, async (t) => {
  const s = await setUp(t);
  const made = hostPCs(t, s);
  const { STRANGER_WITHOUT } = hcs;
  t.after(() => { hcs.STRANGER_WITHOUT = STRANGER_WITHOUT; });
  hcs.STRANGER_WITHOUT = ['vendor'];
  const config = { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image };
  const friend = makeHost(t, config);
  const open = openHost(t, config);
  const trial = makeHost(t, { ...config, hcsGpuWithout: ['serial'] });
  for (const { host, rent, rental } of [friend, open, trial]) {
    const e = rent(rental?.('p'));
    await e.booting;
    assert.equal(e.state, 'running', e.text);
    await host.retireVm('p');
  }
  assert.equal(made.length, 3);
  assert.deepEqual(s.helper.asked.filter((a) => a.op === 'create').map((a) => a.without), [undefined, ['vendor'], ['serial']]);
});

test('host: "Stop sharing" ends a PC with the card also when the hub does not answer, and it stays off', LIMIT, async (t) => {
  const s = await setUp(t);
  hostPCs(t, s);
  const config = { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image };
  // The PC must be off before the hub's first word, which is an error.
  const stopsFirst = async (host, start, kind) => {
    Object.assign(host.engine, { syncNow() {}, freshSync: async () => {} });
    const e = start();
    await e.booting;
    assert.equal(e.state, 'running', e.text);
    const asked = [];
    host.engine.hub.rpc = () => new Promise((_, fail) => { asked.push(fail); });
    const stopped = host.releaseAll(kind, 'pc');
    await until('the PC to be off', () => !s.helper.running.size && !e.vm.pid);
    assert.throws(start, /can't give you its graphics card/, 'it does not start again meanwhile');
    host.engine.hub.rpc = async () => { throw new Error('offline'); };
    for (const fail of asked) fail(new Error('offline'));
    await stopped;
    host.sharing[kind].enabled = false; // (what the app does next)
    return asked.length;
  };

  const friend = makeHost(t, config);
  assert.ok(await stopsFirst(friend.host, friend.rent, 'minipc'));
  assert.equal(friend.host.vms.size, 0);
  assert.deepEqual(fs.readdirSync(path.join(friend.dir, 'vms')), [], 'its disks are gone too');

  const { host, rental, rent, can } = openHost(t, config);
  const start = () => rent(rental('p'));
  assert.ok(await stopsFirst(host, start, 'gpu'));
  assert.equal(can('p'), false, 'the hub still calls the rental active, but the share is off');
});

test('host: the card is in use until the PC is really gone, also after its rental ended', LIMIT, async (t) => {
  const s = await setUp(t);
  hostPCs(t, s);
  const { host, rent } = makeHost(t, { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image });
  const e = rent();
  await e.booting;
  assert.equal(e.state, 'running', e.text);
  s.helper.slowEnd();
  s.helper.drop();
  await until('the PC to break', () => e.state === 'booting');
  const over = host.retireVm('p');
  await wait(300);
  assert.equal(s.helper.running.size, 1);
  assert.equal(host.graphicsBusy(), true, 'Windows is still ending it');
  s.helper.release();
  await over;
  assert.equal(host.graphicsBusy(), false);
  s.nothingLeft();
});

test('host: the app died and starts again: the card is in use until the PC from before is gone', LIMIT, async (t) => {
  const s = await setUp(t);
  hostPCs(t, s);
  const config = { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image };
  const before = makeHost(t, config);
  const file = path.join(before.dir, 'gpu-pc-running.json');
  await before.rent().booting;
  assert.ok(fs.existsSync(file), 'the PC runs: that is written down');
  const left = fs.readFileSync(file);
  await before.host.retireVm('p');
  assert.ok(!fs.existsSync(file), 'the PC is off');

  fs.writeFileSync(file, left);
  s.helper.slowEnd();
  s.helper.ending = s.helper.slow;
  const h = makeHost(t, config, before.dir);
  const { host } = h;
  const share = (on) => { host.sharing.gpu.enabled = host.sharing.minipc.enabled = on; };
  t.after(() => host.stop());
  host.prepareImages = () => {};
  host.started = false;
  share(false); // (nothing else starts then)
  host.start();
  share(true);
  assert.equal(host.graphicsBusy(), true);
  assert.equal(host.graphicsBusyText(), IN_USE, 'there is no PC that its owner could stop');
  assert.equal(host.gpuPcMark(), 98);
  assert.deepEqual(await connect(t, h), { ok: false, retry: true, message: IN_USE });
  let changes = 0;
  host.on('ready-changed', () => { changes += 1; });
  s.helper.release();
  await until('the old PC to be gone', () => !host.graphicsBusy());
  assert.equal(host.gpuPcMark(), 99);
  assert.equal(changes, 1, 'the offer of the card goes on again');
  assert.ok(!fs.existsSync(file));
});

test('host: without a card the renter reads why, in words that say nothing about this PC', LIMIT, async (t) => {
  const s = await setUp(t);
  s.helper.on.create = () => ({ error: 'gpu-refused', detail: 'C:\\Users\\Me\\secret 0x80070005' });
  hostPCs(t, s);
  const { rent } = makeHost(t, { hcsGpuPipe: s.helper.pipe, hcsGpuHelper: process.execPath, hcsGpuImage: s.image });
  const e = rent();
  await e.booting;
  assert.equal(e.state, 'error');
  assert.equal(e.text, 'This PC could not attach its graphics card, so your PC did not start.');
});

test('host: a normal rental is a MiniPC with exactly the options it had before', LIMIT, async (t) => {
  t.mock.method(hcs, 'HcsPC', () => assert.fail('a normal PC must never be one of these'));
  const made = [];
  const { MiniPC } = minipc;
  t.after(() => { minipc.MiniPC = MiniPC; });
  minipc.MiniPC = class {
    constructor(options) { made.push(options); }
    on() {}
    async start() {}
    async stop() {}
    async stats() { return { cpuSeconds: 0 }; }
  };
  for (const os of ['terminal', 'ubuntu2604']) {
    const { host, dir, row } = makeHost(t);
    host.ensureBaseImage = async () => {};
    host.ensureUbuntu = async () => {};
    const e = host.vmEntry(row, key.public, os, os === 'terminal' ? undefined : 'desktop');
    await e.booting;
    assert.equal(e.state, 'running', e.text);
    const { log, baseImage, ...options } = made.pop();
    assert.equal(typeof log, 'function');
    assert.equal(typeof baseImage, os === 'terminal' ? 'undefined' : 'function');
    assert.deepEqual(options, {
      id: 'p', dir: path.join(dir, 'vms', 'p'), cores: 4, ramGb: 4, diskGb: 20, renterKey: key.public, fcnetKey: key.public,
      restoreDataDisk: undefined, accel: 'auto', checkGraphicsLease: undefined, ...(os === 'terminal' ? {} : { bootTimeoutMs: 420_000 }),
    });
  }
});

// ---------------------------------------------------------------------------- engine/engine.js, engine/roles/renter.js

test('renter: it is like a normal PC with its internet and GNOME desktop, and My stuff says which card is in it', LIMIT, async (t) => {
  const prices = { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 };
  const pc = {
    rental_id: 'p', kind: 'minipc', purpose: 'minipc', epoch: 2, state: 'starting', pay_with: 'platform', prices,
    spec: { cores: 4, ram_gb: 4, disk_gb: 20 }, edition: 'desktop', backup: false, has_standby: false, backup_charging: false,
    renter_device: 'me', host: { online: true, pubkey: 'host', alias: 'A', address: { onion: 'a.onion' } },
  };
  const listing = { kind: 'minipc', share_as: 'pc', friend_only: true, prices, offer_id: 'pc', host: 'A', online: true, free: true,
    reach: { tor: true }, desktops: { ubuntu2604: { state: 'ready', pct: 100 } } };
  const records = new Map();
  const booked = [];
  const engine = Object.assign(Object.create(Engine.prototype), {
    user: {}, identity: { deviceId: 'me', device: { public: 'renter' }, renterSsh: key },
    hubInfo: { hub: 17, free_sharing: true, host_controls: true }, creatingPCs: 0, syncNow() {}, toast() {}, log() {}, emit() {},
    config: { packaged: true }, transportMode: 'tor',
    profile: { readSecret: (name, none) => records.get(name) ?? none, writeSecret: (name, rec) => records.set(name, rec) },
    hub: { mode: 'hub', url: 'wss://hub.example', rpc: async (method, args) => {
      if (method === 'list_offers') return [listing];
      if (method !== 'create_rental') return {};
      booked.push(args);
      return pc;
    } },
  });
  const role = engine.renterRole = new RenterRole(engine);
  const { rulesVersion } = await engine.call('legal.get');
  const rent = () => engine.call('rent.minipc', { offerId: 'pc', cores: 4, ramGb: 4, diskGb: 20, backup: false, payWith: 'platform',
    os: 'ubuntu2604', edition: 'desktop', graphics: BACKEND, agreeRules: rulesVersion });
  const pct = (n) => { listing.desktops.ubuntu2604.pct = n; };
  await assert.rejects(rent(), /can't give you its graphics card/);
  pct(98);
  await assert.rejects(rent(), /graphics card is in use right now/);
  assert.equal(booked.length, 0);
  pct(99);
  assert.deepEqual(await rent(), { rentalId: 'p', state: 'starting' });

  const guest = new FakeMiniPC({ id: 'p', renterKey: key.public });
  const commands = [];
  const exec = guest.exec.bind(guest);
  let report = { state: 'ready' };
  guest.exec = (ch, command) => {
    commands.push(command);
    const answer = command.includes('/run/fc-gpu.json') ? JSON.stringify(report) : command.includes('fc-desktop start') ? 'ready 5901\n' : '';
    if (!answer) return exec(ch, command);
    ch.on('end', () => { ch.write(answer); ch.exit(0); ch.end(); }).resume();
  };
  await guest.start();
  t.after(async () => {
    await role.stop();
    await guest.stop();
  });
  role.started = true;
  role.openTunnel = async (_, purpose) => {
    const sock = net.connect(guest.sshPort, '127.0.0.1');
    await once(sock, 'connect');
    return Object.assign(sock, { via: 'tor', status: { ok: true, graphics: purpose.graphics, gpu: { name: CARD } } });
  };
  const says = () => role.rentalsState([pc])[0].message;
  role.onSync({ renting: [pc] });
  const session = role.sessions.get('p');
  await session.waitReady(15_000);
  assert.equal(says(), `Graphics card: ${CARD}`);
  assert.equal(role.internetOf(pc).on, true);
  assert.ok(session.inet);
  assert.equal((await role.openDesktop({ rentalId: 'p' })).graphics, BACKEND);
  assert.match(commands.find((c) => c.includes('fc-desktop start')), /^if \[ ! -x \/usr\/local\/sbin\/fc-gnome-session \]; then exec /);

  report = { state: 'failed', reason: 'no /dev/dxg' };
  session.conn.end();
  await until('My stuff to say so', () => says() === 'The graphics card stopped working. Save your files, then restart this PC.');
  assert.equal(session.state, 'ready');
});
