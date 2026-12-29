'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { RenterRole } = require('../engine/roles/renter');
const commands = require('../engine/roles/desktop-audio-guest');

const id = { rentalId: 'pc', desktopId: 'screen' };
const sound = { ...id, direction: 'sound', streamId: 'sound-stream-0001' };
const mic = { ...id, direction: 'mic', streamId: 'microphone-stream-0001' };
const audio = Uint8Array.from([0xf8, 0xff, 0xfe]).buffer;
const bytes = (...values) => Buffer.from(values);

function screen(t) {
  const events = [];
  const engine = { emit: (...args) => events.push(args) };
  const role = new RenterRole(engine);
  const request = new AbortController();
  const channels = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1, close() {} });
  const viewer = Object.assign(new EventEmitter(), { close() {} });
  const channel = () => Object.assign(new EventEmitter(), {
    close: t.mock.fn(), end: t.mock.fn(), write: t.mock.fn(() => true),
  });
  const conn = {
    forwardOut(_origin, _port, _host, _remote, cb) { cb(null, viewer); },
    exec(command, cb) {
      const ch = Object.assign(channel(), { command });
      channels.push(ch);
      cb(null, ch);
    },
  };
  const session = { state: 'ready', conn, desktopRequest: request };
  role.sessions.set(id.rentalId, session);
  role.desktops.set(id.rentalId, { request, desktopId: id.desktopId, wss: { clients: [], close() {} } });
  const pipe = () => role.pipeDesktop(id.rentalId, ws);
  const call = (key, action, data) => role.desktopAudio({ ...key, action, data });
  async function start(key) {
    const work = call(key, 'start');
    const ch = channels.at(-1);
    ch.emit('data', bytes(1));
    assert.deepEqual(await work, { ready: true });
    return ch;
  }
  const close = () => role.closeDesktop(id);
  t.after(close);
  return { call, channels, channel, start, conn, session, events, pipe, request, ws, viewer, close };
}

test('desktop audio needs a live screen on this login; a probe never starts capture', async (t) => {
  const { call, channels, pipe, session } = screen(t);
  await assert.rejects(call(id, 'probe'), /Open the Ubuntu desktop/);
  pipe();
  await assert.rejects(call({ ...id, desktopId: 'retired' }, 'probe'), /Open the Ubuntu desktop/);
  await assert.rejects(call({ ...mic, direction: '__proto__' }, 'start'), /Invalid/);
  assert.equal(channels.length, 0);
  const result = call(id, 'probe');
  assert.equal(channels[0].command, commands.probe);
  channels[0].emit('data', bytes(3));
  assert.deepEqual(await result, { sound: true, mic: true });
  assert.equal(channels[0].close.mock.callCount(), 1);
  const unsupported = call(id, 'probe');
  channels[1].emit('error', new Error('private guest details'));
  await assert.rejects(unsupported, (err) => /PulseAudio/.test(err.message) && !err.message.includes('private'));
  session.conn = { exec: () => assert.fail('must not use a new login') };
  await assert.rejects(call(mic, 'start'), /Open the Ubuntu desktop/);
});

test('desktop sound: split and coalesced packets, bounded queue, one reader, close on malformed audio', async (t) => {
  const { pipe, call, start, events } = screen(t);
  pipe();
  const ch = await start(sound);
  const read = async () => Array.from(new Uint8Array((await call(sound, 'read')).data));
  const waiting = read();
  await assert.rejects(read(), /already being read/);
  ch.emit('data', bytes(0));
  ch.emit('data', bytes(3, 0xf8, 0xff));
  ch.emit('data', bytes(0xfe, 0, 1, 1, 0, 1, 2, 0, 1, 3, 0, 1, 4));
  assert.deepEqual(await waiting, [0xf8, 0xff, 0xfe]);
  assert.deepEqual([await read(), await read(), await read()], [[2], [3], [4]]);
  assert.equal(ch.write.mock.callCount(), 5);
  assert.deepEqual(events, []);
  const interrupted = read();
  ch.emit('data', bytes(0xff, 0xff));
  await assert.rejects(interrupted, /audio stopped/);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], ['desktop.audioEnded', { ...sound, error: 'Desktop audio stopped. Check the desktop connection.' }]);
  assert.equal(ch.close.mock.callCount(), 1);
  const next = { ...sound, streamId: 'sound-stream-0002' };
  await start(next);
  const pending = call(next, 'read');
  await call(next, 'stop');
  assert.deepEqual(await pending, { stopped: true });
});

test('microphone: only matching binary packets, bounded unacknowledged audio and no replay across mute', async (t) => {
  const { pipe, call, start, events } = screen(t);
  pipe();
  const ch = await start(mic);
  for (const data of [null, 'text', new ArrayBuffer(0), new ArrayBuffer(1276)]) {
    await assert.rejects(call(mic, 'write', data), /Invalid microphone/);
  }
  await assert.rejects(call(mic, 'read'), /Invalid/);
  await assert.rejects(call(mic, 'start'), /already in use/);
  for (let i = 0; i < 8; i++) assert.deepEqual(await call(mic, 'write', audio), { sent: true });
  assert.deepEqual(await call(mic, 'write', audio), { sent: false });
  assert.equal(ch.write.mock.callCount(), 8);
  assert.deepEqual(ch.write.mock.calls[0].arguments[0], bytes(0, 3, 0xf8, 0xff, 0xfe));
  ch.emit('data', bytes(1, 1));
  assert.deepEqual(await call(mic, 'write', audio), { sent: true });
  await call(mic, 'stop');
  assert.equal(ch.end.mock.callCount(), 1);
  const next = { ...mic, streamId: 'microphone-stream-0002' };
  const fresh = await start(next);
  await assert.rejects(call(mic, 'write', audio), /audio stopped/);
  await assert.rejects(call(mic, 'stop'), /audio stopped/);
  assert.equal(fresh.write.mock.callCount(), 0);
  assert.deepEqual(events, []);
  fresh.emit('data', bytes(1)); // unsolicited ACK
  assert.equal(events[0][1].streamId, next.streamId);
});

test('closing either end of the screen or replacing the request stops both directions exactly once', async (t) => {
  for (const end of [(p) => p.ws.emit('close'), (p) => p.viewer.emit('end'), (p) => p.request.abort(), (p) => p.close()]) {
    const p = screen(t);
    p.pipe();
    const output = await p.start(sound);
    const input = await p.start(mic);
    const waiting = p.call(sound, 'read');
    end(p);
    p.close();
    await assert.rejects(waiting, /audio stopped/);
    await assert.rejects(p.call(mic, 'write', audio), /Open the Ubuntu desktop/);
    assert.equal(input.close.mock.callCount(), 1);
    assert.equal(output.close.mock.callCount(), 1);
    assert.deepEqual(p.events.map(([, e]) => e.direction), ['sound', 'mic']);
  }
});

test('cancelling during SSH setup closes even a late callback without activating a stream', async (t) => {
  const p = screen(t);
  p.pipe();
  let complete;
  p.conn.exec = (_command, cb) => { complete = cb; };
  const work = p.call(mic, 'start');
  await p.call(mic, 'stop');
  await assert.rejects(work, /audio stopped/);
  const ch = p.channel();
  complete(null, ch);
  ch.emit('data', bytes(1));
  assert.equal(ch.close.mock.callCount(), 1);
  assert.deepEqual(p.events, []);
});
