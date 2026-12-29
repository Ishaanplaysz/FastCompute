'use strict';
// The boot window, desktop iframe and main page share a session. Only the main document that opened
// the current screen can ask for one audio-only getUserMedia request, following a native confirmation.
const PAGE = 'fc://app/index.html';
const CHANGED = 'The desktop connection changed.';

function createDesktopAudio({ getWindow, callEngine, dialog }) {
  let desktop;

  function visible(wc) {
    const win = getWindow();
    return !!win && !win.isDestroyed() && wc === win.webContents && !wc.isDestroyed() && wc.getURL() === PAGE &&
      win.isVisible() && !win.isMinimized();
  }

  function forget(stream, { stop = true, notify = false } = {}) {
    const { direction } = stream.key;
    if (desktop?.streams.get(direction) !== stream) return;
    desktop.streams.delete(direction);
    stream.cancel.abort();
    clearTimeout(stream.permissionTimer);
    if (stop && stream.started) callEngine('desktop.audio', { ...stream.key, action: 'stop' }).catch(() => {});
    if (notify && !desktop.wc.isDestroyed()) desktop.wc.send('fc:event', 'desktop.audioEnded', stream.key);
  }

  function reset(close = true) {
    if (!desktop) return;
    for (const stream of desktop.streams.values()) forget(stream, { notify: true });
    if (close) desktop = null;
  }

  function watch(win) {
    const wc = win.webContents;
    const mute = () => { if (desktop?.wc === wc) reset(false); };
    const close = () => { if (desktop?.wc === wc) reset(); };
    for (const event of ['close', 'hide', 'minimize']) win.on(event, mute);
    wc.on('did-start-navigation', (details) => { if (details.isMainFrame) close(); });
    wc.on('render-process-gone', close);
    wc.on('destroyed', close);
  }

  function ended({ rentalId, desktopId, direction, streamId }) {
    const stream = desktop?.streams.get(direction);
    if (stream && desktop.id === desktopId && desktop.rentalId === rentalId && stream.key.streamId === streamId) {
      forget(stream, { stop: false }); // main.js forwards the engine event to the renderer
    }
  }

  function grant(wc, details) {
    const stream = desktop?.streams.get('mic');
    if (!stream?.permissionTimer || Date.now() > stream.until || wc !== desktop.wc || !visible(wc) ||
        wc.mainFrame !== desktop.frame || details?.isMainFrame !== true || details.requestingUrl !== PAGE ||
        !['fc://app', 'fc://app/'].includes(details.securityOrigin) ||
        !Array.isArray(details.mediaTypes) || details.mediaTypes.length !== 1 || details.mediaTypes[0] !== 'audio') return false;
    clearTimeout(stream.permissionTimer);
    stream.permissionTimer = null;
    stream.granted = true;
    return true;
  }

  // Keep protocol.js's deny-by-default checks, including media checks. Handle just the one-shot request.
  function permissions(session) {
    return {
      setPermissionCheckHandler: (check) => session.setPermissionCheckHandler(check),
      setPermissionRequestHandler: (request) => session.setPermissionRequestHandler((wc, permission, cb, details) => {
        if (permission === 'media') cb(grant(wc, details));
        else request(wc, permission, cb, details);
      }),
    };
  }

  async function start(wc, key) {
    const { direction } = key;
    const stream = { key, cancel: new AbortController() };
    desktop.streams.set(direction, stream);
    const { signal } = stream.cancel;
    try {
      if (direction === 'mic') {
        const choice = await dialog.showMessageBox(getWindow(), {
          type: 'question', title: 'Share microphone?', signal,
          message: 'Share this PC’s microphone with the open Ubuntu desktop?',
          detail: 'Apps on the rented PC can hear and record you. Only share with a PC you trust. Click Mic live to mute, or close the desktop.',
          buttons: ['Cancel', 'Share microphone'], defaultId: 0, cancelId: 0,
        });
        if (choice.response !== 1) {
          forget(stream);
          return { ready: false };
        }
      }
      if (signal.aborted || !visible(wc)) throw new Error(CHANGED);
      stream.started = true;
      const result = await callEngine('desktop.audio', { ...key, action: 'start' });
      if (!result?.ready || signal.aborted || !visible(wc)) throw new Error(CHANGED);
      if (direction === 'mic') {
        stream.until = Date.now() + 8000;
        stream.permissionTimer = setTimeout(() => forget(stream, { notify: true }), 8000);
      }
      return result;
    } catch (e) {
      forget(stream);
      throw e;
    }
  }

  async function call(event, method, p = {}) {
    const wc = event.sender;
    if (wc !== getWindow()?.webContents || wc.isDestroyed() || event.senderFrame !== wc.mainFrame ||
        event.senderFrame?.url !== PAGE || wc.getURL() !== PAGE) throw new Error('Not allowed.');
    const { rentalId, desktopId, direction, streamId, action } = p;
    if (method === 'desktop.open') {
      reset();
      const next = { wc, frame: wc.mainFrame, rentalId, streams: new Map() };
      desktop = next;
      const result = await callEngine(method, p);
      next.id = result.desktopId;
      return result;
    }
    if (method === 'desktop.close') {
      if (desktop?.rentalId === rentalId) reset();
      return callEngine(method, p);
    }
    if (!desktopId || desktop?.id !== desktopId || desktop.rentalId !== rentalId ||
        desktop.frame !== wc.mainFrame || (action !== 'stop' && !visible(wc))) throw new Error(CHANGED);
    if (action === 'probe') return callEngine(method, { action, rentalId, desktopId });
    if (!['mic', 'sound'].includes(direction) || typeof streamId !== 'string' || !/^[\w-]{16,64}$/.test(streamId)) throw new Error(CHANGED);
    const stream = desktop.streams.get(direction);
    const key = { rentalId, desktopId, direction, streamId };
    if (action === 'start' && !stream) return start(wc, key);
    if (action === 'stop' && !stream) return {};
    if (!stream || stream.key.streamId !== streamId) throw new Error(CHANGED);
    if (action === 'stop') {
      forget(stream);
      return {};
    }
    if (direction === 'sound' && action === 'read') return callEngine(method, { ...key, action });
    if (direction === 'mic' && action === 'write' && stream.granted && p.data instanceof ArrayBuffer &&
        p.data.byteLength > 0 && p.data.byteLength <= 1275) return callEngine(method, { ...key, action, data: p.data });
    throw new Error('Invalid desktop audio request.');
  }

  return { call, watch, permissions, ended, reset };
}

module.exports = { createDesktopAudio };
