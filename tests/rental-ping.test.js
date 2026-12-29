'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { Duplex, duplexPair } = require('node:stream');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Client, Server } = require('ssh2');
const { newSshKey } = require('../engine/identity');
const { RenterRole } = require('../engine/roles/renter');
const { Engine } = require('../engine/engine');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const screen = { rentalId: 'pc', desktopId: 'screen' };

function ready(conn) {
  const role = new RenterRole(new EventEmitter());
  const request = new AbortController();
  role.sessions.set('pc', { state: 'ready', conn, desktopRequest: request });
  role.desktops.set('pc', { ...screen, request, conn });
  return role;
}

test('rental ping waits for the actual SSH peer, including a negative keepalive reply', { timeout: 5000 }, async (t) => {
  // Real ssh2 on an in-memory stream. No listening sockets, user accounts or guest processes.
  // Duplex.from prevents synchronous re-entry into ssh2 while it is sending.
  const [host, renter] = duplexPair().map((stream) => Duplex.from({ readable: stream, writable: stream }));
  const conn = new Client();
  t.after(() => { conn.end(); host.end(); });
  const server = new Server({ hostKeys: [newSshKey('test').private] }, (peer) => {
    peer.on('authentication', (auth) => auth.accept());
  });
  server.injectSocket(host);
  const connected = once(conn, 'ready');
  conn.connect({ sock: renter, username: 'fixture', readyTimeout: 2000 });
  await connected;
  host.pause();
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const role = ready(conn);
  const result = Engine.prototype.dispatch.call({ requireUser() {}, renterRole: role }, 'rental.ping', screen);
  await flush();
  now += 37;
  host.resume();
  assert.deepEqual(await result, { ms: 37 });
  assert.deepEqual(await role.ping(screen), { ms: null }, 'rapid repeat does not send again');
});

test('a timeout preserves SSH reply ordering and blocks extra probes until the late reply drains', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const conn = { _protocol: { ping: t.mock.fn() }, _callbacks: [], _sock: { writable: true } };
  const role = ready(conn);
  const pending = role.ping(screen);
  t.mock.timers.tick(5000);
  assert.deepEqual(await pending, { ms: null });
  const keepalive = t.mock.fn();
  conn._callbacks.push(keepalive);
  assert.deepEqual(await role.ping(screen), { ms: null });
  assert.equal(conn._protocol.ping.mock.callCount(), 1);
  conn._callbacks.shift()(true);
  assert.equal(keepalive.mock.callCount(), 0);
  conn._callbacks.shift()(false);
  const retry = role.ping(screen);
  t.mock.timers.tick(11);
  conn._callbacks.shift()(false);
  assert.deepEqual(await retry, { ms: 11 });
});

test('failed sends, dropped logins, retired desktops and closed terminals have no ping', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const conn = { _protocol: { ping() { throw new Error('closed'); } }, _callbacks: [], _sock: { writable: true } };
  const role = ready(conn);
  const s = role.sessions.get('pc');
  assert.deepEqual(await role.ping(screen), { ms: null });
  assert.equal(conn._callbacks.length, 0);
  conn._protocol.ping = () => {};
  now += 3000;
  const lost = role.ping(screen);
  conn._callbacks.shift()(new Error('connection lost'));
  assert.deepEqual(await lost, { ms: null });
  now += 3000;
  const retired = role.ping(screen);
  s.desktopRequest.abort();
  conn._callbacks.shift()(true);
  assert.deepEqual(await retired, { ms: null });
  s.waitReady = async () => {};
  s.shell = async () => Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close() {} });
  const term = { rentalId: 'pc', ...await role.openTerminal('pc') };
  now += 3000;
  const closing = role.ping(term);
  role.closeTerminal(term.termId);
  conn._callbacks.shift()(true);
  assert.deepEqual(await closing, { ms: null });
  const next = { rentalId: 'pc', ...await role.openTerminal('pc') };
  now += 3000;
  const replaced = role.ping(next);
  role.sessions.set('pc', { ...s, conn: { ...conn } });
  conn._callbacks.shift()(false);
  assert.deepEqual(await replaced, { ms: null });
  assert.deepEqual(await role.ping(next), { ms: null });
});

test('the shared ping label expires, ignores a retired view and never overlaps polls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const calls = [];
  const FC = {
    setText: (el, text) => { el.text = text; },
    call: (name, target, opts) => new Promise((resolve, reject) => calls.push({ name, target, opts, resolve, reject })),
  };
  const context = { FC, window: {}, document: { addEventListener() {} }, setTimeout, clearTimeout, Date };
  vm.runInNewContext(readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'terminal.js'), 'utf8'), context);
  const label = {};
  const stop = FC.watchRentalPing(label, screen);
  assert.equal(calls[0].name, 'rental.ping');
  assert.equal(calls[0].opts.quiet, true);
  calls[0].resolve({ ms: 12.8 });
  await flush();
  assert.equal(label.text, 'Ping 13 ms');
  t.mock.timers.tick(3000);
  t.mock.timers.tick(10000);
  assert.equal(label.text, 'Ping —');
  assert.equal(calls.length, 2);
  stop();
  const close = FC.watchRentalPing(label, { rentalId: 'pc', termId: 'next' });
  calls[2].resolve({ ms: 0.8 });
  await flush();
  calls[1].resolve({ ms: 300 });
  await flush();
  assert.equal(label.text, 'Ping <1 ms');
  t.mock.timers.tick(3000);
  calls[3].reject(new Error('offline'));
  await flush();
  assert.equal(label.text, 'Ping —');
  close();
  t.mock.timers.tick(10000);
  assert.equal(label.text, '');
  assert.equal(calls.length, 4);
});
