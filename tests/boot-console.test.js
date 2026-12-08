'use strict';
// The "Starting your computer" window's engine side (engine/roles/renter.js): the boot text from the host is cleaned
// (no colour codes or control characters, at most 400 lines), and ONE 'console' tunnel is kept per starting mini-PC
// while a window keeps asking: reconnected while it starts, closed when it is ready or nobody asked for 30 s.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { RenterRole, cleanConsoleLine, ConsoleText, CONSOLE_LINES } = require('../engine/roles/renter');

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

function fakeRole() {
  const engine = {
    log() {},
    emit() {},
    profile: { readSecret: () => ({ os: 'alpine' }), writeSecret() {} },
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
    opened.push({ rental: rental.rental_id, kind: purpose.kind });
    if (answer) throw answer;
    const stream = new PassThrough();
    opened[opened.length - 1].stream = stream;
    return stream;
  };
  return { role, row, opened, setAnswer: (e) => { answer = e; } };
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
