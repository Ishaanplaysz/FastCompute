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

  // A frame in two pieces; the host is not trusted (no colour codes, only known words).
  st.write('{"p":{"state":"preparing","os":"ubuntu","text":"x","prep":{"what":"ubuntu","pct":45,"step":"evil","label":"Setting\\u001b[31m up","detail":"Installing');
  await tick();
  st.write(' the desktop: installed 9 of 153 parts"}}}\n');
  await tick();
  info = role.bootConsole('rent-1');
  assert.deepEqual(info.start.prep, { what: 'ubuntu', pct: 45, step: 'setup', label: 'Setting up', detail: 'Installing the desktop: installed 9 of 153 parts' });
  assert.equal(info.start.pct, 38);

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
  setAnswer(Object.assign(new Error('unknown request'), { retry: false }));
  await assert.rejects(role.useAlpine('rent-1'), /older FastCompute, so it can not switch\. Cancel \(it is free\) and rent Alpine instead/);
  assert.equal(role.osOf(role.renting[0]), 'ubuntu');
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

test('renter use check: the busy CPU seconds in the mini-PC\'s own /proc/stat (idle and waiting for the disk do not count)', () => {
  const { busySeconds } = require('../engine/roles/renter');
  // user nice system idle iowait irq softirq steal guest guest_nice, in 1/100 seconds
  const stat = 'cpu  1000 50 300 90000 700 20 30 5 400 0\ncpu0 500 25 150 45000 350 10 15 2 200 0\nintr 123\n';
  assert.equal(busySeconds(stat), (1000 + 50 + 300 + 20 + 30 + 5) / 100);
  assert.equal(busySeconds('cpu  1 2 3'), null, 'too few numbers');
  assert.equal(busySeconds('nothing here'), null);
  assert.equal(busySeconds(''), null);
});
