'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDesktopAudio } = require('../app/main/desktop-audio');
const { setUiPermissions } = require('../app/main/protocol');

const page = 'fc://app/index.html';
const mic = { rentalId: 'pc', desktopId: 'current', streamId: 'microphone-stream-1', direction: 'mic' };
const sound = { ...mic, direction: 'sound', streamId: 'sound-stream-001' };
const packet = new ArrayBuffer(20);

function fixture(t) {
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: { url: page }, getURL: () => page, isDestroyed: () => false, send: t.mock.fn(),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  });
  const dialog = { showMessageBox: t.mock.fn(async () => ({ response: 1 })) };
  const engine = t.mock.fn(async (method) => method === 'desktop.open' ? { desktopId: mic.desktopId } : { ready: true });
  const gate = createDesktopAudio({ getWindow: () => win, callEngine: engine, dialog });
  gate.watch(win);
  let check, request;
  setUiPermissions(gate.permissions({
    setPermissionCheckHandler(fn) { check = fn; },
    setPermissionRequestHandler(fn) { request = fn; },
  }), () => wc);
  const details = { isMainFrame: true, requestingUrl: page, securityOrigin: 'fc://app', mediaTypes: ['audio'] };
  const ask = (extra, type = 'media', from = wc) => {
    let result;
    request(from, type, (v) => { result = v; }, { ...details, ...extra });
    return result;
  };
  const event = { sender: wc, senderFrame: wc.mainFrame };
  const call = (action, key = mic, e = event) => gate.call(e, 'desktop.audio', { ...key, action });
  const open = () => gate.call(event, 'desktop.open', { rentalId: mic.rentalId });
  const close = () => gate.call(event, 'desktop.close', { rentalId: mic.rentalId });
  t.after(() => gate.reset());
  return { wc, win, check, details, ask, gate, call, open, close, engine, dialog };
}

test('media permission is never general, even with an active screen; sound does not authorize input', async (t) => {
  const { wc, ask, call, open, check, details, dialog } = fixture(t);
  assert.equal(ask(), false);
  await assert.rejects(call('start'), /changed/);
  await open();
  await assert.rejects(call('start', mic, { sender: wc, senderFrame: { url: page } }), /Not allowed/);
  await assert.rejects(call('start', { ...mic, desktopId: 'stale' }), /changed/);
  await call('start', sound);
  assert.equal(ask(), false);
  assert.equal(dialog.showMessageBox.mock.callCount(), 0);
  assert.equal(ask({}, 'fullscreen'), true);
  assert.equal(check(wc, 'media', 'fc://app', { ...details, mediaType: 'audio' }), false);
  assert.equal(ask({}, 'display-capture'), false);
});

test('each enablement asks in native UI, is audio-only, short-lived and consumed exactly once', async (t) => {
  const { wc, ask, call, open, dialog } = fixture(t);
  await open();
  const write = () => call('write', { ...mic, data: packet });
  await call('start');
  assert.equal(dialog.showMessageBox.mock.calls[0].arguments[1].defaultId, 0);
  await assert.rejects(write(), /Invalid/);
  for (const mediaTypes of [[], ['video'], ['audio', 'video'], ['audio', 'audio'], null]) assert.equal(ask({ mediaTypes }), false);
  assert.equal(ask({ isMainFrame: false }), false);
  assert.equal(ask({ requestingUrl: 'fc://app/desktop.html' }), false);
  assert.equal(ask({ securityOrigin: undefined }), false);
  assert.equal(ask({ securityOrigin: 'https://unrelated.invalid' }), false);
  assert.equal(ask({}, 'media', { ...wc }), false);
  assert.equal(ask({}, 'display-capture'), false);
  assert.equal(ask(), true);
  assert.equal(ask(), false);
  await write();
  await call('stop');
  await assert.rejects(write(), /changed/);
  await call('start');
  assert.equal(dialog.showMessageBox.mock.callCount(), 2);
  t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
  assert.equal(ask(), false);
});

test('cancellation and late permission responses cannot start a microphone', async (t) => {
  const { call, open, close, dialog, engine, ask } = fixture(t);
  await open();
  dialog.showMessageBox.mock.mockImplementationOnce(async () => ({ response: 0 }));
  assert.deepEqual(await call('start'), { ready: false });
  let resolve;
  dialog.showMessageBox.mock.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
  const pending = call('start');
  await close();
  resolve({ response: 1 });
  await assert.rejects(pending, /changed/);
  assert.equal(ask(), false);
  assert.deepEqual(engine.mock.calls.map((c) => c.arguments[0]), ['desktop.open', 'desktop.close']);
});

test('hiding, navigating, guest revocation, screen replacement and renderer exit invalidate grants', async (t) => {
  for (const event of [
    ({ win }) => win.emit('hide'),
    ({ win }) => win.emit('minimize'),
    ({ wc }) => wc.emit('did-start-navigation', { isMainFrame: true }),
    ({ wc }) => wc.emit('render-process-gone'),
    ({ gate }) => gate.ended(mic),
    ({ open }) => open(),
  ]) {
    const p = fixture(t);
    await p.open();
    await p.call('start');
    p.wc.emit('did-start-navigation', { isMainFrame: false });
    p.gate.ended({ ...mic, streamId: 'stale' });
    assert.equal(p.wc.send.mock.callCount(), 0);
    await event(p);
    assert.equal(p.ask(), false);
    await assert.rejects(p.call('write', { ...mic, data: packet }), /changed/);
  }
});
