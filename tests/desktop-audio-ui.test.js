'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const id = { rentalId: 'pc', desktopId: 'screen' };
const flush = () => new Promise(setImmediate);
const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'desktop-audio.js'), 'utf8');

function page(t) {
  const elements = {};
  const events = {};
  const writes = [];
  const element = (tag, props) => (elements[props.id] = {
    ...props, tag,
    addEventListener(key, cb) { this[key] = cb; },
    setAttribute(key, value) { this[key] = value; },
  });
  const FC = {
    h: element,
    ui: { button: (label, props) => element('button', { label, ...props }), setLabel: (b, label) => { b.label = label; } },
    setText: (node, text) => { node.text = text; },
    on: (name, cb) => { events[name] = cb; },
    call: t.mock.fn(async (_, p) => {
      if (p.action === 'probe') return { sound: true, mic: true };
      if (p.action === 'start') return { ready: true };
      if (p.action === 'write') writes.push(p);
      return {};
    }),
  };
  const track = {
    readyState: 'live', stop: t.mock.fn(),
    addEventListener(key, cb) { this[key] = cb; },
  };
  const media = { getTracks: () => [track], getAudioTracks: () => [track] };
  const mediaDevices = { getUserMedia: t.mock.fn(async () => media) };
  const permission = { state: 'granted' };
  const reader = { cancel: t.mock.fn(async () => {}), read: () => new Promise((resolve) => { reader.send = resolve; }) };
  class Codec {
    static async isConfigSupported() { return { supported: true }; }
    constructor({ output }) { this.output = output; this.encodeQueueSize = 0; }
    configure() {}
    close() { this.state = 'closed'; }
    encode() {
      this.output({ byteLength: 1, copyTo(data) { new Uint8Array(data)[0] = 42; } });
    }
  }
  const on = (name, cb) => { events[name] = cb; };
  const env = {
    FC, crypto: { randomUUID }, addEventListener: on, document: { addEventListener: on },
    navigator: { mediaDevices, permissions: { query: async () => permission } },
    AudioEncoder: Codec, AudioDecoder: Codec, AudioContext: class {},
    MediaStreamTrackProcessor: class { readable = { getReader: () => reader }; },
    MutationObserver: class { constructor(fn) { events.navigate = fn; } observe() {} },
  };
  env.window = env;
  vm.runInNewContext(source, env);
  const audio = FC.createDesktopAudio();
  return { FC, audio, mic: elements['desktop-mic'], sound: elements['desktop-sound'], mediaDevices, media,
    events, track, permission, reader, writes, env };
}

test('the UI probes without permission or capture; absent guest tools or codecs disable affected controls', async (t) => {
  const p = page(t);
  assert.ok(p.mic.disabled && p.sound.disabled);
  p.FC.call.mock.mockImplementationOnce(async () => { throw new Error('PulseAudio is not running.'); });
  await p.audio.connect(id);
  assert.ok(p.mic.disabled && p.sound.disabled);
  assert.match(p.audio.note.text, /PulseAudio/);
  await p.mic.click();
  p.env.MediaStreamTrackProcessor = undefined;
  await p.audio.connect(id);
  assert.equal(p.mic.disabled, true);
  assert.equal(p.sound.disabled, false);
  assert.equal(p.mediaDevices.getUserMedia.mock.callCount(), 0);
  assert.deepEqual(p.FC.call.mock.calls.map((v) => v.arguments[1].action), ['probe', 'probe']);
});

test('mic denial never opens a device; stale getUserMedia immediately releases every arriving track', async (t) => {
  const p = page(t);
  await p.audio.connect(id);
  p.FC.call.mock.mockImplementationOnce(async () => ({ ready: false }));
  await p.mic.click();
  assert.equal(p.mediaDevices.getUserMedia.mock.callCount(), 0);
  let complete;
  p.mediaDevices.getUserMedia.mock.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  const opening = p.mic.click();
  await flush();
  await p.audio.connect({ ...id, desktopId: 'replacement' });
  complete(p.media);
  await opening;
  assert.equal(p.track.stop.mock.callCount(), 1);
  assert.equal(p.mic.label, 'Mic off');
  assert.deepEqual(p.writes, []);
});

test('an incompatible guest source fails before local capture and leaves the sound side usable', async (t) => {
  const p = page(t);
  await p.audio.connect(id);
  p.FC.call.mock.mockImplementationOnce(async () => { throw new Error('Ubuntu cannot create a private microphone.'); });
  await p.mic.click();
  assert.equal(p.mediaDevices.getUserMedia.mock.callCount(), 0);
  assert.equal(p.mic.disabled, true);
  assert.equal(p.sound.disabled, false);
  assert.match(p.audio.note.text, /private microphone/);
});

test('stereo playback drops excess buffered sound and stops immediately on mute', async (t) => {
  const p = page(t);
  const starts = [];
  const close = t.mock.fn(async () => {});
  const release = t.mock.fn();
  p.env.AudioContext = class {
    currentTime = 0;
    async resume() {}
    createBuffer() { return { duration: 0.02, getChannelData() { return new Float32Array(960); } }; }
    createBufferSource() { return { connect() {}, start(at) { starts.push(at); } }; }
    close = close;
  };
  p.env.EncodedAudioChunk = class {};
  p.env.AudioDecoder = class extends p.env.AudioDecoder {
    decodeQueueSize = 0;
    decode() {
      this.output({ sampleRate: 48000, numberOfChannels: 2, numberOfFrames: 960, copyTo() {}, close: release });
    }
  };
  await p.audio.connect(id);
  let frames = 0, finish;
  p.FC.call.mock.mockImplementation(async (_, { action }) => {
    if (action === 'start') return { ready: true };
    if (action === 'read') {
      if (++frames <= 20) return { data: new ArrayBuffer(10) };
      return new Promise((resolve) => { finish = resolve; });
    }
    return {};
  });
  const playback = p.sound.click();
  await flush();
  assert.ok(starts.length > 0 && starts.at(-1) <= 0.1);
  assert.equal(release.mock.callCount(), 20);
  p.sound.click();
  assert.equal(close.mock.callCount(), 1);
  finish({ data: new ArrayBuffer(10) });
  await playback;
  assert.equal(release.mock.callCount(), 20);
  assert.equal(p.sound.label, 'Sound off');
  assert.equal(p.mediaDevices.getUserMedia.mock.callCount(), 0);
});

test('only the current screen gets audio; pressing mute clears capture before IPC finishes', async (t) => {
  const p = page(t);
  await p.audio.connect(id);
  p.mic.click();
  await flush();
  assert.equal(p.mic.label, 'Mic live');
  assert.equal(p.mediaDevices.getUserMedia.mock.calls[0].arguments[0].video, false);
  const frame = { close: t.mock.fn() };
  p.reader.send({ value: frame, done: false });
  await flush();
  assert.equal(frame.close.mock.callCount(), 1);
  assert.equal(p.writes.length, 1);
  const { data, ...sent } = p.writes[0];
  assert.equal(sent.desktopId, id.desktopId);
  assert.equal(sent.rentalId, id.rentalId);
  assert.deepEqual([...new Uint8Array(data)], [42]);
  p.events['desktop.audioEnded']({ ...sent, streamId: 'old' });
  assert.equal(p.track.stop.mock.callCount(), 0);
  p.mic.click();
  assert.equal(p.track.stop.mock.callCount(), 1);
  assert.equal(p.reader.cancel.mock.callCount(), 1);
  p.reader.send({ value: frame, done: false });
  await flush();
  assert.equal(frame.close.mock.callCount(), 2);
  assert.equal(p.writes.length, 1);
  assert.equal(p.mic.label, 'Mic off');
});

test('revocation, device loss, navigation and teardown all release active capture and reset the indicator', async (t) => {
  for (const revoke of [
    (p) => { p.permission.state = 'denied'; p.permission.onchange(); },
    (p) => p.track.ended(),
    (p) => p.track.mute(),
    (p) => p.events.navigate(),
    (p) => p.events.pagehide(),
    (p) => { p.env.document.hidden = true; p.events.visibilitychange(); },
    (p) => p.events['desktop.audioEnded'](p.FC.call.mock.calls[1].arguments[1]),
    (p) => p.audio.disconnect(),
  ]) {
    const p = page(t);
    await p.audio.connect(id);
    p.mic.click();
    await flush();
    revoke(p);
    assert.equal(p.track.stop.mock.callCount(), 1);
    assert.equal(p.mic['aria-pressed'], 'false');
    assert.equal(p.FC.call.mock.calls.at(-1).arguments[1].action, 'stop');
  }
});
