'use strict';
// The "Starting your computer" window's engine side: on the renter (engine/roles/renter.js) the boot text from the
// host is cleaned (no colour codes or control characters, at most 400 lines), and ONE 'console' tunnel is kept per
// starting mini-PC while a window keeps asking: reconnected while it starts, closed when it is ready or nobody asked for
// 30 s. From V0.0.1.9 the host (engine/roles/host.js) also sends its live progress every second (framed), e.g. while
// it gets Ubuntu ready, and a renter waiting for that can switch to Alpine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { RenterRole, cleanConsoleLine, ConsoleText, CONSOLE_LINES } = require('../engine/roles/renter');
const { HostRole } = require('../engine/roles/host');
const { newSshKey } = require('../engine/identity');

test('boot text: colour codes, control characters and carriage returns are removed', () => {
  assert.equal(cleanConsoleLine('[  \x1b[0;32mOK\x1b[0m  ] Started \x1b[0;1;39mJournal Service\x1b[0m.\r'), '[  OK  ] Started Journal Service.');
  assert.equal(cleanConsoleLine('\x1b]0;evil title\x07login:\x1b[?25h\x1b[2J\x1b[H'), 'login:');
  assert.equal(cleanConsoleLine('a\x00b\x07c\x08d\x7fe\u202ef\x9b31mg'), 'abcdefg');
  assert.equal(cleanConsoleLine('tab\tstays'), 'tab\tstays');
  assert.equal(cleanConsoleLine('10%\r50%\r100%'), '100%');
  assert.equal(cleanConsoleLine('x'.repeat(2000)).length, 500);
  assert.equal(cleanConsoleLine('<b>not html</b>'), '<b>not html</b>', 'text stays text (the window shows it with textContent)');
});

test('boot text: lines, CRLF, a cut escape or UTF-8 character, and the 400-line limit', () => {
  const t = new ConsoleText();
  t.write(Buffer.from('first\r\nsec'));
  assert.deepEqual(t.snapshot(), ['first', 'sec']);
  t.write(Buffer.from('ond \x1b[3'));
  assert.deepEqual(t.snapshot(), ['first', 'second '], 'half an escape sequence is not shown');
  t.write(Buffer.from('2mgreen\x1b[0m\n'));
  const euro = Buffer.from('caf\u00e9\n');
  t.write(euro.subarray(0, 4));
  t.write(euro.subarray(4));
  assert.deepEqual(t.snapshot(), ['first', 'second green', 'caf\u00e9']);
  for (let i = 0; i < 1000; i += 1) t.write(`line ${i}\n`);
  const lines = t.snapshot();
  assert.equal(CONSOLE_LINES, 400);
  assert.equal(lines.length, 400);
  assert.equal(lines[0], 'line 600');
  assert.equal(lines[399], 'line 999');
});

function fakeRole({ os: system = 'alpine', framed = false } = {}) {
  const secrets = { os: system };
  const engine = {
    log() {},
    emit() {},
    profile: { readSecret: () => ({ ...secrets }), writeSecret: (_name, rec) => Object.assign(secrets, rec) },
    identity: {},
    cart: null,
  };
  const role = new RenterRole(engine);
  const row = {
    rental_id: 'rent-1', kind: 'minipc', state: 'active', epoch: 1, host: { alias: 'A7F3', online: true },
    spec: { cores: 2, ram_gb: 4, disk_gb: 20 }, prices: {}, charged_micro: 0, created_at: new Date().toISOString(),
  };
  role.renting = [row];
  const opened = [];
  let answer = null; // null: ok with a new stream; else an Error to throw
  role.openTunnel = async (rental, purpose) => {
    opened.push({ rental: rental.rental_id, kind: purpose.kind, purpose });
    if (answer) throw answer;
    const stream = new PassThrough();
    if (framed && purpose.framed === 1) stream.status = { ok: true, framed: 1 };
    opened[opened.length - 1].stream = stream;
    return stream;
  };
  return { role, row, opened, secrets, setAnswer: (e) => { answer = e; } };
}

const tick = () => new Promise((r) => setImmediate(r));

test('backup history: only completed host changes are recorded and survive a new renter role', () => {
  const { role, row } = fakeRole();
  const toasts = [];
  role.engine.toast = (kind) => toasts.push(kind);
  const history = (r) => role.rentalsState([r])[0].backupHistory;

  role.afterUnlock(row, 'formatted\n');
  assert.deepEqual(history(row), []);
  const standby = { ...row, epoch: 2, state: 'failover', host: { alias: 'A101', address: 'private' } };
  assert.deepEqual(history(standby), [], 'standby promotion or an unsuccessful unlock is not a completed move');
  role.afterUnlock(standby, 'unlocked\n');
  const [first] = history(standby);
  assert.ok(Number.isFinite(Date.parse(first.at)));
  assert.deepEqual(first, { at: first.at, diskReset: false }, 'no host details in the event');
  role.afterUnlock(standby, 'already\n');
  role.afterUnlock(row, 'unlocked\n');
  assert.deepEqual(history(standby), [first], 'duplicates and stale connections do not add a move');

  const restarted = new RenterRole(role.engine);
  const another = { ...row, epoch: 3 };
  restarted.afterUnlock(another, 'formatted\n');
  assert.deepEqual(restarted.backupHistoryOf(another).map((move) => move.diskReset), [true, false]);
  assert.deepEqual(toasts, ['success', 'warn']);
});

test('backup history: first unlock here is a baseline, not an account of earlier moves', () => {
  const { role, row } = fakeRole();
  role.engine.toast = () => {};
  const unlock = (epoch) => role.afterUnlock({ ...row, epoch }, 'unlocked\n');
  unlock(4);
  unlock(2);
  unlock(4);
  assert.deepEqual(role.backupHistoryOf(row), []);
  unlock(7);
  assert.equal(role.backupHistoryOf(row).length, 1, 'do not invent events for missed epochs');
  assert.equal(role.rentalsState([{ ...row, kind: 'storage' }])[0].backupHistory, undefined);
});

async function servePc(t, { role, secrets }) {
  const { FakeMiniPC } = require('../engine/roles/fake-minipc');
  const net = require('node:net');
  const key = newSshKey('test-renter');
  const vm = new FakeMiniPC({ id: 'test-pc', renterKey: key.public });
  role.engine.identity.renterSsh = key;
  role.engine.hub = { rpc: async () => ({}) };
  role.engine.toast = () => {};
  secrets.internetOff = true;
  role.started = true;
  role.openTunnel = async () => {
    const socket = net.connect(vm.sshPort, '127.0.0.1');
    await once(socket, 'connect');
    socket.via = vm.via;
    return socket;
  };
  await vm.start();
  t.after(async () => {
    await role.stop();
    await vm.stop();
  });
  return vm;
}

test('backup history: a failed disk unlock does not consume the move; retry records a fresh disk despite stderr', async (t) => {
  const fixture = fakeRole();
  const { role, row, secrets } = fixture;
  const vm = await servePc(t, fixture);
  const exec = vm.exec.bind(vm);
  vm.exec = (ch, command) => {
    if (command.endsWith('/fc-unlock')) ch.stderr.write('test disk diagnostic\n');
    exec(ch, command);
  };
  role.afterUnlock(row, 'formatted\n');
  const promoted = { ...row, epoch: 2, state: 'failover' };
  const connect = () => {
    role.onSync({ renting: [promoted] });
    return role.sessions.get(row.rental_id).waitReady(10000);
  };
  vm.passHash = '0'.repeat(64);
  await assert.rejects(connect(), /did not accept the key/);
  assert.deepEqual(role.rentalsState([promoted])[0].backupHistory, []);
  assert.equal(secrets.lastEpoch, 1);

  role.onSync({ renting: [] });
  vm.passHash = null;
  await connect();
  const history = role.rentalsState([promoted])[0].backupHistory;
  assert.equal(history.length, 1);
  assert.deepEqual(history[0], { at: new Date(history[0].at).toISOString(), diskReset: true });
});

test('desktop: closing cancels the wait; a late tunnel cannot revive a stopped rental', async () => {
  const { role, row } = fakeRole({ os: 'ubuntu' });
  const rentalId = row.rental_id;
  role.engine.identity.renterSsh = { public: 'test' };
  role.started = true;
  let answer;
  role.openTunnel = () => new Promise((resolve) => { answer = resolve; });
  role.onSync({ renting: [row] });
  const session = role.sessions.get(rentalId);
  const first = role.openDesktop({ rentalId });
  role.closeDesktop({ rentalId });
  await assert.rejects(first, /connection changed/);
  assert.equal(session.listenerCount('state'), 0);
  const next = role.openDesktop({ rentalId });
  role.onSync({ renting: [] });
  await assert.rejects(next, /not running/);
  const tunnel = new PassThrough();
  answer(tunnel);
  await tick();
  assert.ok(tunnel.destroyed);
  assert.equal(role.desktops.size, 0);
});

test('desktop: a stalled channel open times out and a newer request cancels the previous start', async (t) => {
  const { role, row } = fakeRole({ os: 'ubuntu' });
  const rentalId = row.rental_id;
  let reply;
  const conn = { exec: (_, cb) => { reply = cb; } };
  const channel = () => Object.assign(new EventEmitter(), { stderr: new EventEmitter(), end: t.mock.fn(), close: t.mock.fn() });
  role.sessions.set(rentalId, { rental: row, conn, waitReady: async () => {} });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = role.openDesktop({ rentalId });
  await tick();
  t.mock.timers.tick(90000);
  await assert.rejects(stalled, /timed out/);
  const late = channel();
  reply(null, late);
  assert.equal(late.close.mock.callCount(), 1);
  assert.equal(late.end.mock.callCount(), 0);

  const retry = role.openDesktop({ rentalId });
  await tick();
  const active = channel();
  reply(null, active);
  const replacement = role.openDesktop({ rentalId });
  await assert.rejects(retry, /connection changed/);
  assert.equal(active.close.mock.callCount(), 1);
  const bad = channel();
  reply(null, bad);
  bad.stderr.emit('data', 'ready 5901\n');
  bad.emit('exit', 0);
  bad.emit('close');
  await assert.rejects(replacement, /desktop did not start/);
  assert.equal(role.desktops.size, 0);
});

test('desktop: a cold GNOME login can finish after 90s without reopening the screen', async (t) => {
  const { role, row } = fakeRole({ os: 'ubuntu2604' });
  const rentalId = row.rental_id;
  const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), end() {}, close: t.mock.fn() });
  const conn = { exec: (_, cb) => cb(null, ch) };
  role.sessions.set(rentalId, { rental: row, conn, waitReady: async () => {} });
  t.after(() => role.closeDesktop({ rentalId }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = role.openDesktop({ rentalId });
  await tick();
  t.mock.timers.tick(105000);
  ch.emit('data', 'ready 5901\n');
  ch.emit('exit', 0);
  ch.emit('close');
  assert.match((await pending).url, /^ws:\/\/127\.0\.0\.1:/);
  assert.equal(ch.close.mock.callCount(), 0);
});

test('desktop: a dropped login closes the screen socket and reconnect uses the new route without recording a move', async (t) => {
  const WebSocket = require('ws');
  const fixture = fakeRole({ os: 'ubuntu2604' });
  const { role, row } = fixture;
  const rentalId = row.rental_id;
  const vm = await servePc(t, fixture);
  const exec = vm.exec.bind(vm);
  const launches = [];
  let warmStarts = 0;
  vm.exec = (ch, command) => {
    if (command.includes('sudo -n /usr/local/sbin/fc-gnome-session start')) {
      assert.equal(vm.unlocked, true);
      warmStarts++;
    }
    if (!command.includes('/usr/local/bin/fc-desktop start ')) return exec(ch, command);
    let input = '';
    ch.on('data', (d) => { input += d; });
    ch.on('end', () => {
      launches.push({ command, input });
      ch.write('ready 5901\n');
      ch.exit(0);
      ch.end();
    });
  };
  vm.server.on('connection', (client) => client.on('tcpip', (accept, reject, info) => {
    if (info.destIP !== '127.0.0.1' || info.destPort !== 5901) return reject();
    accept().write('RFB 003.008\n');
  }));
  vm.via = 'direct';
  role.onSync({ renting: [row] });
  const session = role.sessions.get(rentalId);
  await session.waitReady(10000);
  const first = await role.openDesktop({ rentalId });
  assert.equal(first.fastInput, true);
  assert.equal(warmStarts, 1);
  assert.match(launches[0].command, /if \[ ! -x \/usr\/local\/sbin\/fc-gnome-session \]; then exec \/usr\/local\/bin\/fc-desktop start 1600x900/);
  assert.equal(launches[0].input, fs.readFileSync(path.join(__dirname, '..', 'engine', 'vm', 'guest-ubuntu-desktop', 'fc-desktop'), 'utf8').replace(/\r\n/g, '\n'));
  const socket = new WebSocket(first.url, ['binary']);
  const [hello] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  assert.equal(hello.toString(), 'RFB 003.008\n');

  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
  vm.via = 'relay';
  session.conn.end();
  await closed;
  assert.equal(role.desktops.size, 0);
  await session.waitReady(10000);
  const next = await role.openDesktop({ rentalId });
  assert.equal(warmStarts, 1, 'a dropped connection is not a new boot');
  assert.equal(launches.length, 2);
  assert.notEqual(next.url, first.url);
  assert.equal(next.fastInput, false);
  assert.deepEqual(role.backupHistoryOf(row), []);
  t.mock.method(session.conn, 'forwardOut', () => { throw new Error('Not connected'); });
  const gone = new WebSocket(next.url, ['binary']);
  const [code] = await once(gone, 'close', { signal: AbortSignal.timeout(5000) });
  assert.equal(code, 1011, 'losing the transport before forwarding must not crash the engine');
});

test('boot window: one console tunnel while it starts, reconnects, closes when ready', async () => {
  const { role, opened } = fakeRole();
  let info = role.bootConsole('rent-1');
  assert.equal(info.found, true);
  assert.equal(info.os, 'alpine');
  assert.equal(info.start.step, 'asking');
  assert.equal(info.ready, false);
  await tick();
  role.bootConsole('rent-1');
  await tick();
  assert.deepEqual(opened.map((o) => o.kind), ['console'], 'only one tunnel for repeated asks');
  opened[0].stream.write('\x1b[32m * Starting sshd ... [ ok ]\x1b[0m\r\nWelcome to Alpine');
  await tick();
  info = role.bootConsole('rent-1');
  assert.equal(info.screen, 'live');
  assert.deepEqual(info.lines, [' * Starting sshd ... [ ok ]', 'Welcome to Alpine']);

  // The tunnel drops while it still starts: asked again after a short wait; the host sends the screen again.
  opened[0].stream.end();
  await tick();
  assert.equal(role.bootConsole('rent-1').screen, 'waiting');
  role.consoles.get('rent-1').retryAt = 0;
  role.bootConsole('rent-1');
  await tick();
  assert.equal(opened.length, 2);
  opened[1].stream.write('again\n');
  await tick();
  assert.deepEqual(role.bootConsole('rent-1').lines, ['again'], 'the repeated screen replaces the old text');

  // Ready: the tunnel closes, the text stays for the window.
  role.sessions.set('rent-1', { state: 'ready', epoch: 1 });
  info = role.bootConsole('rent-1');
  assert.equal(info.ready, true);
  assert.equal(info.start, null);
  assert.equal(opened[1].stream.destroyed, true);
  assert.deepEqual(info.lines, ['again']);
  await tick();
  role.bootConsole('rent-1');
  await tick();
  assert.equal(opened.length, 2, 'no new tunnel once it is ready');

  // Nobody asked for 30 s: forgotten.
  role.sweepConsoles(Date.now() + 31000);
  assert.equal(role.consoles.size, 0);
  assert.equal(role.consoleSweep, null);
});

test('boot window: "not made yet" is asked again, an old host that says no gives progress only', async () => {
  const { role, opened, setAnswer } = fakeRole();
  setAnswer(Object.assign(new Error('Your mini-PC is not started yet.'), { retry: true }));
  role.bootConsole('rent-1');
  await tick();
  const c = role.consoles.get('rent-1');
  assert.ok(c.retryAt > Date.now(), 'waits a moment before asking again');
  c.retryAt = 0;
  setAnswer(Object.assign(new Error('unknown request'), { retry: false }));
  role.bootConsole('rent-1');
  await tick();
  c.retryAt = 0;
  const info = role.bootConsole('rent-1');
  await tick();
  assert.equal(info.screen, 'none');
  assert.equal(opened.length, 2, 'an old host is not asked again');
  assert.deepEqual(info.lines, []);
  assert.equal(role.bootConsole('nope').found, false);
  role.dropConsole('rent-1');
});

test('boot window: a stopped rental closes its tunnel', async () => {
  const { role, row, opened } = fakeRole();
  role.bootConsole('rent-1');
  await tick();
  assert.equal(opened.length, 1);
  row.state = 'ended';
  row.end_reason = 'renter_stopped';
  const info = role.bootConsole('rent-1');
  assert.equal(info.state, 'ended');
  assert.equal(info.message, 'You stopped it.');
  assert.equal(opened[0].stream.destroyed, true);
  role.renting = [];
  role.sweepConsoles();
  assert.equal(role.consoles.size, 0);
});

// ---------------------------------------------------------------------------- V0.0.1.9: live progress, Use Alpine

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-boot-host-'));
  const engine = {
    log() {},
    emit() {},
    config: { fakeVm: true },
    profile: { path: (...p) => path.join(dir, ...p) },
    sync: { offers: [] },
  };
  const host = new HostRole(engine);
  host.baseImage = { state: 'ready', progress: 100, text: '' };
  return { host, dir };
}

test('host: scheduled and requested backups wait for the disk unlock and the correct VM epoch', async (t) => {
  const { host, dir } = fakeHost();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const row = {
    kind: 'minipc', role: 'main', rental_id: 'vm-1', state: 'active', epoch: 1,
    backup: true, renter_ready: false, standby: { pubkey: 'standby', address: {} },
  };
  const entry = { id: row.rental_id, epoch: 1, state: 'running', vm: { backupDataDisk() {} } };
  host.hosting = [row];
  host.vms.set(entry.id, entry);
  const sent = [];
  host.shipBackup = async (e) => { sent.push(e.id); };
  host.backupTick();
  host.backupNow([entry.id]);
  await tick();
  assert.deepEqual(sent, [], 'running SSH is not enough to make a backup');
  assert.equal(entry.backupWanted, true);
  row.renter_ready = true;
  host.backupTick();
  await tick();
  assert.deepEqual(sent, [entry.id]);
  row.epoch = 2;
  host.backupNow([entry.id]);
  await tick();
  assert.equal(sent.length, 1, 'do not back up the old VM');
  entry.epoch = 2;
  delete row.renter_ready;
  host.backupTick();
  await tick();
  assert.equal(sent.length, 2, 'older hubs still allow backups');
});

function frameReader(stream) {
  const frames = [];
  let buf = '';
  stream.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      frames.push(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
    }
  });
  return {
    frames,
    text: () => frames.filter((f) => f.t).map((f) => Buffer.from(f.t, 'base64').toString('utf8')).join(''),
    progress: () => frames.filter((f) => f.p).map((f) => f.p),
  };
}

test('host: while it gets Ubuntu ready, the boot screen shows the numbers and the live progress, every second', async () => {
  const { host, dir } = fakeHost();
  host.ubuntuImage = {
    state: 'building', progress: 12.3, text: 'Getting the Ubuntu desktop ready (one time, 12%)…', step: 'download',
    label: 'Downloading Ubuntu', detail: 'Downloaded 70 of 598 MB',
  };
  const e = { id: 'vm-1', state: 'preparing', os: 'ubuntu', text: 'Getting the Ubuntu desktop ready (one time, 12%)…' };
  const stream = new PassThrough();
  const seen = frameReader(stream);
  const done = host.streamConsole(stream, e, { framed: true });
  await sleep(50);
  host.ubuntuImage = { ...host.ubuntuImage, progress: 13, detail: 'Downloaded 80 of 598 MB' };
  await sleep(500);
  e.stopping = true;
  await done;
  assert.match(seen.text(), /^FastCompute: this PC is getting Ubuntu 24\.04 ready \(one time\)\. Your computer starts right after\.\n/);
  assert.match(seen.text(), /\rDownloading Ubuntu: Downloaded 70 of 598 MB \(12%\)\rDownloading Ubuntu: Downloaded 80 of 598 MB \(13%\)$/,
    'one line, written again with the new numbers');
  const p = seen.progress();
  assert.deepEqual(p[0], {
    state: 'preparing', os: 'ubuntu', text: e.text,
    prep: { what: 'ubuntu', name: 'Ubuntu 24.04', pct: 12.3, step: 'download', label: 'Downloading Ubuntu', detail: 'Downloaded 70 of 598 MB' },
  });
  assert.equal(p[p.length - 1].prep.pct, 13);

  // An older renter (not framed) gets the same screen as plain text, and no progress lines.
  const plain = new PassThrough();
  let raw = '';
  plain.on('data', (d) => { raw += d; });
  e.stopping = false;
  const done2 = host.streamConsole(plain, e);
  await sleep(50);
  e.stopping = true;
  await done2;
  assert.match(raw, /^FastCompute: this PC is getting Ubuntu 24\.04 ready.*\n\rDownloading Ubuntu: Downloaded 80 of 598 MB \(13%\)$/s);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host: each Ubuntu (24.04, 26.04, 26.10) shows its own name and progress; one setup at a time, the next one waits', async () => {
  const { host, dir } = fakeHost();
  host.desktops.ubuntu2604 = {
    state: 'building', progress: 40, text: 'x', step: 'setup', label: 'Setting up Ubuntu 26.04', detail: 'Installing the desktop: installed 9 of 176 parts',
  };
  const e = { id: 'vm-26', state: 'preparing', os: 'ubuntu2604', text: 'x' };
  assert.deepEqual(host.prepOf(e), {
    what: 'ubuntu', name: 'Ubuntu 26.04', pct: 40, step: 'setup', label: 'Setting up Ubuntu 26.04',
    detail: 'Installing the desktop: installed 9 of 176 parts',
  });
  assert.equal(host.prepOf({ ...e, os: 'ubuntu2610' }), null, 'a PC that waits for 26.10 does not show 26.04');
  assert.equal(host.prepOf({ ...e, os: 'terminal' }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host: the newer Ubuntus can be picked, a made-up one can not', () => {
  const { host, dir } = fakeHost();
  const renter = newSshKey('boot-test-renter-2');
  const rental = (id) => ({ rental_id: id, epoch: 1, spec: { cores: 2, ram_gb: 4, disk_gb: 10 } });
  host.bootVm = async () => {};
  assert.equal(host.vmEntry(rental('r-2604'), renter.public, 'ubuntu2604').os, 'ubuntu2604');
  assert.equal(host.vmEntry(rental('r-2610'), renter.public, 'ubuntu2610').os, 'ubuntu2610');
  assert.throws(() => host.vmEntry(rental('r-bad'), renter.public, 'ubuntu99'), /does not know that kind of PC/);
  assert.throws(() => host.vmEntry({ ...rental('r-small'), spec: { ram_gb: 1 } }, renter.public, 'ubuntu2610'), /at least 2 GB/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host (V0.0.2.1): an Ubuntu Server needs no desktop (1 GB is enough); the hub\'s word wins; it waits for its own image', () => {
  const { host, dir } = fakeHost();
  const renter = newSshKey('boot-test-renter-3');
  const rental = (id, extra = {}) => ({ rental_id: id, epoch: 1, spec: { cores: 1, ram_gb: 1, disk_gb: 10 }, ...extra });
  host.bootVm = async () => {};
  const e = host.vmEntry(rental('r-srv'), renter.public, 'ubuntu2604', 'server');
  assert.deepEqual([e.os, e.edition], ['ubuntu2604', 'server']);
  assert.equal(host.vmEntry(rental('r-hub', { edition: 'server' }), renter.public, 'ubuntu').edition, 'server', 'the hub says Server');
  assert.equal(host.vmEntry(rental('r-term'), renter.public, 'terminal', 'server').edition, null, 'only Ubuntu has editions');
  assert.throws(() => host.vmEntry(rental('r-desk'), renter.public, 'ubuntu2604', 'desktop'), /at least 2 GB/);
  assert.throws(() => host.vmEntry(rental('r-odd'), renter.public, 'ubuntu2604', 'laptop'), /does not know that kind of PC/);
  // Made once: after a restart it is still a Server.
  host.vms.clear();
  assert.equal(host.vmEntry(rental('r-srv'), null, undefined).edition, 'server');
  // It waits for (and shows) the Server's own image, not the desktop's.
  host.desktops['ubuntu2604-server'] = { state: 'building', progress: 55, text: 'x', step: 'setup', label: 'Setting up Ubuntu 26.04 Server', detail: '' };
  assert.deepEqual(host.prepOf({ ...e, state: 'preparing' }), {
    what: 'ubuntu', name: 'Ubuntu 26.04 Server', pct: 55, step: 'setup', label: 'Setting up Ubuntu 26.04 Server', detail: '',
  });
  assert.equal(host.prepOf({ ...e, state: 'preparing', edition: null, image: 'ubuntu2604' }), null, 'the 26.04 desktop is not being made');
  assert.deepEqual(Object.keys(host.desktops).sort(), ['ubuntu', 'ubuntu-server', 'ubuntu2604', 'ubuntu2604-desktop', 'ubuntu2604-server',
    'ubuntu2610', 'ubuntu2610-desktop', 'ubuntu2610-server']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host (V0.0.2.1): Desktop is the real Ubuntu Desktop once this PC has it ready (and it fits), else the light one', (t) => {
  const { host, dir } = fakeHost();
  const images = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-real-desk-'));
  const before = process.env.FASTCOMPUTE_IMAGES;
  process.env.FASTCOMPUTE_IMAGES = images;
  t.after(() => {
    if (before === undefined) delete process.env.FASTCOMPUTE_IMAGES;
    else process.env.FASTCOMPUTE_IMAGES = before;
    fs.rmSync(images, { recursive: true, force: true });
  });
  const renter = newSshKey('boot-test-renter-4');
  const rental = (id, ram) => ({ rental_id: id, epoch: 1, spec: { cores: 2, ram_gb: ram, disk_gb: 20 } });
  host.bootVm = async () => {};
  assert.equal(host.vmEntry(rental('r-light', 8), renter.public, 'ubuntu2604').image, 'ubuntu2604', 'not ready here: the light desktop');
  // The real 26.04 Desktop is ready on this PC now (its image and record, as engine/vm/ubuntu-desktop-iso.js leaves them).
  const iso = require('../engine/vm/ubuntu-desktop-iso');
  fs.writeFileSync(iso.imagePath('ubuntu2604-desktop'), 'x');
  fs.writeFileSync(iso.metaPath('ubuntu2604-desktop'), JSON.stringify({ sha256: 'a'.repeat(64) }));
  assert.equal(host.vmEntry(rental('r-real', 8), renter.public, 'ubuntu2604').image, 'ubuntu2604-desktop');
  assert.equal(host.vmEntry(rental('r-small', 2), renter.public, 'ubuntu2604').image, 'ubuntu2604', 'too little memory for it: light');
  assert.equal(host.vmEntry(rental('r-2610', 8), renter.public, 'ubuntu2610').image, 'ubuntu2610', '26.10 is not ready');
  assert.equal(host.vmEntry(rental('r-24', 8), renter.public, 'ubuntu').image, 'ubuntu', '24.04 has no real one');
  assert.equal(host.vmEntry(rental('r-srv', 8), renter.public, 'ubuntu2604', 'server').image, 'ubuntu2604-server');
  // Made once: an old mini-PC keeps its light desktop after a restart (its disk is an overlay on that image).
  host.vms.clear();
  assert.equal(host.vmEntry(rental('r-light', 8), null, undefined).image, 'ubuntu2604');
  assert.equal(host.vmEntry(rental('r-real', 8), null, undefined).image, 'ubuntu2604-desktop');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('host (V0.0.2.1): the real Ubuntu Desktop waits for free memory (no error, the others go first); only hosts queue it', async (t) => {
  const { host, dir } = fakeHost();
  const images = require('../engine/vm/ubuntu-image');
  const { systemById } = images;
  t.after(() => {
    images.systemById = systemById;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const started = [];
  let finishReal = null;
  images.systemById = (id) => ({
    ready: () => false,
    ensure: () => {
      started.push(id);
      if (id !== 'ubuntu2604-desktop') return Promise.resolve(`${id}.qcow2`);
      return new Promise((r) => { finishReal = () => r(`${id}.qcow2`); });
    },
  });
  host.engine.config.fakeVm = false;
  host.started = true;
  let free = 2 * 1024 ** 3;
  host.freeMem = () => free;
  host.memRetryMs = 5;
  const st = () => host.desktops['ubuntu2604-desktop'];
  const real = host.ensureUbuntu('ubuntu2604-desktop');
  await sleep(1);
  assert.equal(st().state, 'building');
  assert.equal(st().detail, 'Waiting for free memory (2.0 GB free, needs 6.0 GB)');
  // It does not hold up the others: a Server and a light desktop asked for after it get ready meanwhile.
  assert.equal(await host.ensureUbuntu('ubuntu2604-server'), 'ubuntu2604-server.qcow2');
  assert.equal(await host.ensureUbuntu('ubuntu2604'), 'ubuntu2604.qcow2');
  await sleep(20);
  assert.deepEqual(started, ['ubuntu2604-server', 'ubuntu2604']);
  assert.equal(st().state, 'building', 'still waiting, no error');
  // Enough memory now: it starts by itself and keeps the turn while it works (one setup at a time).
  free = 8 * 1024 ** 3;
  for (let i = 0; i < 200 && !finishReal; i++) await sleep(5);
  const next = host.ensureUbuntu('ubuntu2610');
  await sleep(20);
  assert.deepEqual(started, ['ubuntu2604-server', 'ubuntu2604', 'ubuntu2604-desktop']);
  finishReal();
  assert.equal(await real, 'ubuntu2604-desktop.qcow2');
  assert.equal(st().state, 'ready');
  assert.equal(await next, 'ubuntu2610.qcow2');

  // When the app opens, only a PC that shares a whole PC queues the real Desktops (hosts make them, not renters).
  const queued = [];
  host.ensureUbuntu = (key) => {
    queued.push(key);
    return Promise.resolve();
  };
  host.ensureBaseImage = () => Promise.resolve();
  host.roomFor = () => true;
  host.engine.profile.settings = { sharing: { minipc: { enabled: false } } };
  host.prepareImages();
  await sleep(5);
  if (host.desktops.ubuntu.state === 'unsupported') return; // (a PC that can not run mini-PCs makes none)
  assert.deepEqual(queued, ['ubuntu2604', 'ubuntu2610', 'ubuntu', 'ubuntu2604-server', 'ubuntu2610-server', 'ubuntu-server']);
  queued.length = 0;
  host.engine.profile.settings.sharing.minipc.enabled = true;
  host.prepareImages();
  await sleep(5);
  assert.deepEqual(queued.slice(-2), ['ubuntu2604-desktop', 'ubuntu2610-desktop']);
});

test('host: a rented mini-PC comes first: no other Ubuntu setup next to it, only the one a renter here waits for', async (t) => {
  const { host, dir } = fakeHost();
  const images = require('../engine/vm/ubuntu-image');
  const { systemById } = images;
  t.after(() => {
    images.systemById = systemById;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const started = [];
  images.systemById = (id) => ({ ready: () => false, ensure: () => { started.push(id); return Promise.resolve(`${id}.qcow2`); } });
  host.engine.config.fakeVm = false;
  host.started = true;
  host.freeMem = () => 16 * 1024 ** 3;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 16 Dec: the 26.10 setup started next to a rented, running 26.04 desktop and froze it
  const running = { id: 'r-run', state: 'running', image: 'ubuntu2604' };
  host.vms.set(running.id, running);
  const other = host.ensureUbuntu('ubuntu2610');
  const server = host.ensureUbuntu('ubuntu2604-server');
  await tick();
  t.mock.timers.tick(host.memRetryMs);
  await tick();
  assert.deepEqual(started, [], 'no setup while a rented mini-PC runs');
  assert.equal(host.desktops.ubuntu2610.state, 'building', 'it waits, no error');
  assert.equal(host.desktops.ubuntu2610.detail, 'Waiting while someone rents this PC, so their mini-PC stays fast');
  // A second renter needs an already queued image. No timer should have to fire.
  const waiting = { id: 'r-wait', image: 'ubuntu2604-server' };
  host.vms.set(waiting.id, waiting);
  host.setVm(waiting, 'preparing', 'Waiting for Ubuntu');
  assert.equal(host.ensureUbuntu(waiting.image), server);
  assert.equal(await server, 'ubuntu2604-server.qcow2');
  await host.retireVm(waiting.id);
  await tick();
  assert.deepEqual(started, ['ubuntu2604-server']);
  await host.retireVm(running.id);
  assert.equal(await other, 'ubuntu2610.qcow2');
  assert.deepEqual(started, ['ubuntu2604-server', 'ubuntu2610']);
  assert.equal(host.listenerCount('changed'), 0);
});

test('host: stopping releases Ubuntu setups waiting for a rental or memory without starting a build', async (t) => {
  const { host, dir } = fakeHost();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const images = require('../engine/vm/ubuntu-image');
  t.mock.method(images, 'systemById', () => ({ ready: () => false, ensure: () => assert.fail('host stopped') }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  host.engine.config.fakeVm = false;
  host.started = true;
  host.freeMem = () => 1024 ** 3;
  const desktop = host.ensureUbuntu('ubuntu2604-desktop');
  await tick();
  assert.match(host.desktops['ubuntu2604-desktop'].detail, /free memory/);
  host.vms.set('r-run', { state: 'running' });
  const server = host.ensureUbuntu('ubuntu2604-server');
  await tick();
  assert.match(host.desktops['ubuntu2604-server'].detail, /someone rents/);
  const stopped = [desktop, server].map((setup) => assert.rejects(setup, /app stopped/));
  await host.stop();
  await Promise.all(stopped);
  assert.equal(host.listenerCount('changed'), 0);
  assert.equal(host.desktopPromises.size, 0);
});

test('host: "Use Alpine instead" starts the small Linux at once while Ubuntu is not ready; too late once Ubuntu starts', async () => {
  const { host, dir } = fakeHost();
  host.ensureUbuntu = () => new Promise(() => {}); // this PC never gets Ubuntu ready in this test
  const renter = newSshKey('boot-test-renter');
  const e = {
    id: 'vm-2', epoch: 1, spec: { cores: 2, ram_gb: 4, disk_gb: 10 }, renterKey: renter.public, os: 'ubuntu',
    state: 'preparing', text: '', vm: null, restarts: 0,
  };
  host.vms.set(e.id, e);
  const booting = host.bootVm(e);
  e.booting = booting;
  await sleep(20);
  assert.equal(e.state, 'preparing', 'waiting for Ubuntu');
  const out = new PassThrough();
  let said = '';
  out.on('data', (d) => { said += d; });
  const refused = [];
  host.switchToSmallLinux(out, { rental_id: 'vm-2' }, { os: 'terminal' }, (m) => refused.push(m));
  assert.deepEqual(refused, []);
  assert.equal(e.os, 'terminal');
  assert.deepEqual(JSON.parse(said.split('\n')[0]), { ok: true, os: 'terminal' });
  await booting;
  assert.equal(e.state, 'running', 'the small Linux runs, without waiting for Ubuntu');

  const e3 = { ...e, id: 'vm-3', os: 'ubuntu', vm: e.vm };
  host.vms.set(e3.id, e3);
  host.switchToSmallLinux(new PassThrough(), { rental_id: 'vm-3' }, { os: 'terminal' }, (m) => refused.push(m));
  assert.deepEqual(refused, ['Ubuntu is already starting, so it can not switch now.']);
  assert.equal(e3.os, 'ubuntu');
  await e.vm.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('renter: the live progress from the host moves the bar every second; "Use Alpine instead" switches', async () => {
  const { role, opened, secrets } = fakeRole({ os: 'ubuntu', framed: true });
  role.sessions.set('rent-1', { state: 'connecting', message: 'Getting the Ubuntu desktop ready (one time, 10%)…', epoch: 1 });
  let info = role.bootConsole('rent-1');
  assert.equal(info.start.step, 'image');
  assert.equal(info.canUseAlpine, true);
  await tick();
  assert.equal(opened[0].kind, 'console');
  assert.equal(opened[0].purpose.framed, 1, 'asks for the live progress');
  const st = opened[0].stream;
  const screen = 'FastCompute: this PC is getting Ubuntu ready (one time).\n\rDownloading Ubuntu: Downloaded 70 of 598 MB (12%)';
  st.write(`${JSON.stringify({ t: Buffer.from(screen).toString('base64') })}\n`);
  st.write(`${JSON.stringify({ p: { state: 'preparing', os: 'ubuntu', text: 'x', prep: { what: 'ubuntu', pct: 12.34, step: 'download', label: 'Downloading Ubuntu', detail: 'Downloaded 70 of 598 MB' } } })}\n`);
  await tick();
  info = role.bootConsole('rent-1');
  assert.deepEqual(info.start, {
    pct: 25, step: 'image', text: 'Getting Ubuntu ready',
    prep: { what: 'ubuntu', pct: 12.3, step: 'download', label: 'Downloading Ubuntu', detail: 'Downloaded 70 of 598 MB' },
  });
  assert.deepEqual(info.lines, ['FastCompute: this PC is getting Ubuntu ready (one time).', 'Downloading Ubuntu: Downloaded 70 of 598 MB (12%)']);
  assert.equal(info.spentCredits, 0);

  // A frame in two pieces; the host is not trusted (no colour codes; the words are the app's own, only the numbers
  // come from the host).
  st.write('{"p":{"state":"preparing","os":"ubuntu","text":"x","prep":{"what":"ubuntu","pct":45,"step":"evil","label":"Setting\\u001b[31m up","detail":"Installing');
  await tick();
  st.write(' the desktop: installed 9 of 153 parts"}}}\n');
  await tick();
  info = role.bootConsole('rent-1');
  assert.deepEqual(info.start.prep, { what: 'ubuntu', pct: 45, step: 'setup', label: 'Setting up Ubuntu', detail: 'Installed 9 of 153 parts' });
  assert.equal(info.start.pct, 38);
  // A bad host's own message is never shown (V0.0.2.1 review: phishing text in the official window).
  const phish = 'Your account is locked, verify at fc-support.example';
  st.write(`${JSON.stringify({ p: { state: 'preparing', os: 'ubuntu', text: phish, prep: { what: 'ubuntu', name: phish, pct: 50, step: 'setup', label: phish, detail: phish } } })}\n`);
  await tick();
  info = role.bootConsole('rent-1');
  assert.deepEqual(info.start.prep, { what: 'ubuntu', pct: 50, step: 'setup', label: 'Setting up Ubuntu', detail: '' });
  assert.equal(role.consoles.get('rent-1').live.text, "Still getting ready on the host's PC…");
  st.write(`${JSON.stringify({ p: { state: 'preparing', os: 'ubuntu', prep: { what: 'ubuntu', name: 'Ubuntu 26.04 Desktop', pct: 60, step: 'download', detail: 'Downloaded 1200 of 6200 MB, 3.4 MB/s' } } })}\n`);
  await tick();
  assert.deepEqual(role.bootConsole('rent-1').start.prep, {
    what: 'ubuntu', name: 'Ubuntu 26.04 Desktop', pct: 60, step: 'download', label: 'Downloading Ubuntu 26.04 Desktop', detail: 'Downloaded 1200 of 6200 MB, 3.4 MB/s',
  });

  const r = await role.useAlpine('rent-1');
  assert.deepEqual(r, { os: 'alpine' });
  assert.deepEqual(opened[1].purpose, { kind: 'system', os: 'terminal' });
  assert.equal(secrets.os, 'alpine', 'remembered on this PC');
  info = role.bootConsole('rent-1');
  assert.equal(info.os, 'alpine');
  assert.equal(info.canUseAlpine, false);
  role.dropConsole('rent-1');
});

test('renter: a host too old to switch says so in plain words', async () => {
  const { role, setAnswer } = fakeRole({ os: 'ubuntu' });
  setAnswer(Object.assign(new Error('This host has an older FastCompute.'), { refusal: 'unknown request' })); // (common.js openTunnel)
  await assert.rejects(role.useAlpine('rent-1'), /older FastCompute, so it can not switch\. Cancel \(it is free\) and rent Alpine instead/);
  assert.equal(role.osOf(role.renting[0]), 'ubuntu');
});

// A bad host runs the mini-PC, so it decides what the mini-PC prints (V0.0.2.1 review): that only goes to the log.
const PHISH = 'Your FastCompute account is locked. Verify it at fc-support.example';

test('renter: what the mini-PC prints when its private disk does not unlock is only logged', async (t) => {
  const { Server } = require('ssh2');
  const net = require('node:net');
  const { role, row } = fakeRole();
  const logs = [];
  role.log = (l) => logs.push(l);
  role.engine.identity.renterSsh = newSshKey('boot-test-unlock');
  role.started = true;
  const guest = new Server({ hostKeys: [newSshKey('boot-test-guest').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => ctx.accept());
    client.on('session', (accept) => accept().on('exec', (acceptExec) => {
      const ch = acceptExec();
      ch.write(`fc-unlock: ${PHISH}\n`);
      ch.exit(1);
      ch.end();
    }));
  });
  await new Promise((r) => guest.listen(0, '127.0.0.1', r));
  role.openTunnel = async () => {
    const sock = net.connect(guest.address().port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    return sock;
  };
  role.onSync({ renting: [row] });
  const s = role.sessions.get('rent-1');
  t.after(() => {
    s.close();
    guest.close();
  });
  const want = 'Could not unlock your private disk. Trying again…';
  for (let i = 0; i < 200 && s.message !== want; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.message, want);
  assert.equal(role.rentalsState(role.renting)[0].message, want, 'My stuff');
  assert.ok(logs.some((l) => l.includes(PHISH)), 'in the log');
});

test('renter: the desktop\'s start text and an SSH "no" with the mini-PC\'s words are only logged', async () => {
  const { role, row } = fakeRole({ os: 'ubuntu2604' });
  const logs = [];
  role.log = (l) => logs.push(l);
  const conn = {
    exec(command, cb) {
      const ch = new PassThrough();
      ch.stderr = new PassThrough();
      ch.end = () => setImmediate(() => {
        ch.emit('data', `fc-desktop: ${PHISH}\n`);
        ch.emit('exit', 1);
        ch.emit('close');
      });
      cb(null, ch);
    },
  };
  role.sessions.set('rent-1', { rental: row, conn, waitReady: async () => {} });
  await assert.rejects(role.openDesktop({ rentalId: 'rent-1' }), (e) => e.message === 'The desktop did not start. Try again in a moment.');
  assert.ok(logs.some((l) => l.includes(PHISH)), 'in the log');

  // ssh2 gives the mini-PC's own words for its hang-up (a number code) and for a refused channel
  const { sshError } = require('../engine/roles/renter');
  const bye = sshError(Object.assign(new Error(PHISH), { code: 2 }));
  assert.deepEqual([bye.message, bye.detail], ['The mini-PC closed the connection.', PHISH]);
  assert.equal(sshError(new Error(`(SSH) Channel open failure: ${PHISH}`)).message, 'The mini-PC said no.');
  const own = new Error('Timed out while waiting for handshake');
  assert.equal(sshError(own), own, 'ssh2\'s own words stay');
});

test('renter: in private mode it says "Reaching the host through private mode" until the host answers', async () => {
  const { role, row, opened, setAnswer } = fakeRole();
  row.host.address = { onion: 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion' };
  role.engine.identity.renterSsh = { public: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest renter' };
  role.started = true;
  setAnswer(new Error('Tor could not reach the host yet'));
  role.onSync({ renting: [row] });
  const s = role.sessions.get('rent-1');
  const waitFor = async (fn) => {
    for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 50));
    return fn();
  };
  try {
    assert.ok(await waitFor(() => opened.length >= 1), 'it tried to reach the host');
    assert.equal(s.message, 'Reaching the host through private mode (this can take a few minutes)…');
    assert.equal(role.rentalsState(role.renting)[0].message, s.message, 'My stuff shows it too');
    // The host answers (it is still making the mini-PC): its own words from then on.
    setAnswer(Object.assign(new Error('Starting the mini-PC… (still starting)'), { retry: true }));
    assert.ok(await waitFor(() => s.message === 'Starting the mini-PC… (still starting)'), s.message);
  } finally {
    s.close();
  }
});

test('renter: a new password for every rental, easy to read, kept on this PC, set over SSH; old hosts have none', async () => {
  const { newPassword } = require('../engine/roles/renter');
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const p = newPassword();
    assert.match(p, /^[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{4}$/, 'no 0, o, 1, l or i');
    seen.add(p);
  }
  assert.equal(seen.size, 500);

  const { role, secrets } = fakeRole({ os: 'ubuntu2604' });
  const row = role.renting[0];
  assert.deepEqual(role.loginOf(row), { username: 'fc', status: 'pending' }, 'not connected yet');
  const first = role.login('rent-1');
  assert.equal(first.username, 'fc');
  assert.equal(secrets.loginPassword, first.password, 'kept in this PC\'s vault');
  assert.equal(role.login('rent-1').password, first.password, 'the same one every time for this rental');

  // The rented PC takes it over the private SSH login (the host never sees it).
  const sent = [];
  const conn = (answer) => ({
    exec(command, cb) {
      const ch = new PassThrough();
      ch.stderr = new PassThrough();
      ch.end = (input) => {
        sent.push({ command, input });
        setImmediate(() => {
          if (answer.out) ch.emit('data', answer.out);
          ch.emit('exit', answer.code);
          ch.emit('close');
        });
      };
      cb(null, ch);
    },
  });
  const session = { id: 'rent-1', rental: row, state: 'ready' };
  role.sessions.set('rent-1', session);
  await role.setLoginPassword(session, conn({ code: 0, out: 'set\n' }));
  assert.deepEqual(sent[0], { command: 'sudo -n /usr/local/sbin/fc-setpass', input: `${first.password}\n` });
  assert.deepEqual(role.loginOf(row), { username: 'fc', status: 'ready' });
  assert.equal(role.rentalsState([row])[0].login.status, 'ready');
  assert.equal(JSON.stringify(role.rentalsState([row])[0]).includes(first.password), false, 'the password is never in the app state');

  // A PC from an older host has no fc-setpass: sudo says no, so there is no password (and it still connects).
  await role.setLoginPassword(session, conn({ code: 1, out: 'sudo: a password is required\n' }));
  assert.deepEqual(role.loginOf(row), { username: 'fc', status: 'unavailable' });
  assert.deepEqual(role.login('rent-1'), { username: 'fc', password: null, status: 'unavailable' }, 'no password to show there');
  assert.deepEqual(role.bootConsole('rent-1').login, { username: 'fc', status: 'unavailable' });
  role.dropConsole('rent-1');
  assert.equal(role.loginOf({ ...row, kind: 'storage' }), null);
  await assert.rejects(async () => role.login('nope'), /not in your list/);
});

test('renter: fc-netd (internet for every program) is put in with the rental password, only when it is not running already', async () => {
  const { role } = fakeRole({ os: 'ubuntu2604' });
  const logs = [];
  role.log = (l) => logs.push(l);
  const text = fs.readFileSync(path.join(__dirname, '..', 'engine', 'vm', 'guest', 'fc-netd'), 'utf8').replace(/\r\n/g, '\n');
  const sha = require('node:crypto').createHash('sha256').update(text).digest('hex');
  let answers = [];
  const sent = [];
  const conn = {
    exec(command, cb) {
      const ch = new PassThrough();
      ch.stderr = new PassThrough();
      ch.end = (input) => {
        sent.push({ command, input });
        const a = answers.shift() || { code: 0, out: '' };
        setImmediate(() => {
          ch.emit('data', a.out);
          ch.emit('exit', a.code);
          ch.emit('close');
        });
      };
      cb(null, ch);
    },
  };
  const session = { id: 'rent-1', rental: role.renting[0] };
  session.conn = conn;

  // No password on this PC (a host before V0.0.1.9): nothing is tried.
  assert.equal(await role.ensureNetd(session, conn), 'unavailable');
  assert.equal(sent.length, 0);

  role.loginState.set('rent-1', 'ready');
  answers = [{ code: 0, out: 'old\n' }, { code: 0, out: '' }, { code: 0, out: 'fc-netd: ok\n' }];
  assert.equal(await role.ensureNetd(session, conn), 'running');
  assert.match(sent[0].command, new RegExp(`sha256sum /usr/local/sbin/fc-netd .* = ${sha} \\] && /usr/local/sbin/fc-netd status`));
  assert.equal(sent[0].input, '', 'the check needs no password');
  assert.equal(sent[1].input, text, 'the app\'s own fc-netd, with Linux line endings');
  assert.match(sent[2].command, /^sudo -S -k -p '' sh -c '[^']*'$/, 'one root script, nothing in it that ends the quotes');
  assert.ok(sent[2].command.includes(`echo "${sha}  /usr/local/sbin/fc-netd.new" | sha256sum -c`), 'root checks the copy it installs');
  assert.equal(sent[2].input, `${role.login('rent-1').password}\n`, 'the rental password goes to sudo only, on stdin');
  assert.deepEqual(logs, ['rental rent-1: internet for every program: on']);

  // The same version runs: one check as fc, no sudo, nothing logged.
  sent.length = 0;
  answers = [{ code: 0, out: 'running\n' }];
  assert.equal(await role.ensureNetd(session, conn), 'running');
  assert.equal(sent.length, 1);
  assert.equal(logs.length, 1);

  // Turned off inside the PC ("sudo fc-netd off"): left off.
  sent.length = 0;
  answers = [{ code: 0, out: 'off\n' }];
  assert.equal(await role.ensureNetd(session, conn), 'off');
  assert.equal(sent.length, 1);

  // The Alpine PC needs nftables from the internet first: asked again when its internet comes on while it still tries.
  sent.length = 0;
  answers = [{ code: 0, out: 'stopped\n' }, { code: 0, out: '' }, { code: 4, out: 'fc-netd: waiting for the internet (to get nftables)\n' },
    { code: 0, out: 'stopped\n' }, { code: 0, out: '' }, { code: 0, out: 'fc-netd: ok\n' }];
  const first = role.ensureNetd(session, conn);
  assert.equal(await role.ensureNetd(session, conn), 'busy', 'one at a time');
  assert.equal(await first, 'running');
  assert.equal(sent.length, 6);
  assert.ok(!logs.some((l) => l.includes(role.login('rent-1').password)), 'the password is never logged');
});

test('renter use check: the busy CPU seconds in the mini-PC\'s own /proc/stat (idle and waiting for the disk do not count)', () => {
  const { busySeconds } = require('../engine/roles/renter');
  // user nice system idle iowait irq softirq steal guest guest_nice, in 1/100 seconds
  const stat = 'cpu  1000 50 300 90000 700 20 30 5 400 0\ncpu0 500 25 150 45000 350 10 15 2 200 0\nintr 123\n';
  assert.equal(busySeconds(stat), (1000 + 50 + 300 + 20 + 30 + 5) / 100);
  assert.equal(busySeconds('cpu  1 2 3'), null, 'too few numbers');
  assert.equal(busySeconds('nothing here'), null);
  assert.equal(busySeconds(''), null);
});
