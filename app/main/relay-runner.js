'use strict';
// The private relay's window (app/relay): a hidden, sandboxed Chromium window that holds the relay links (WebRTC) for
// the engine (engine/net/relay.js). The engine talks to it directly over a MessagePort; this file only opens it, hands
// each side its end of a new port, and closes it when the app quits. Main process only.
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { app, BrowserWindow, MessageChannelMain, session } = require('electron');

const RELAY_DIR = path.join(__dirname, '..', 'relay');
const PARTITION = 'fc-relay-worker'; // in-memory session, separate from the app UI
const LOAD_TIMEOUT_MS = 20 * 1000;

function isInsideRelayDir(url) {
  if (!url.startsWith('file:')) return false;
  const file = path.resolve(fileURLToPath(url)).toLowerCase();
  return file.startsWith(path.resolve(RELAY_DIR).toLowerCase() + path.sep);
}

function createRelayRunner({ log = () => {} } = {}) {
  let win = null;
  let ready = null;
  let sessionReady = false;

  function relaySession() {
    const ses = session.fromPartition(PARTITION);
    if (!sessionReady) {
      sessionReady = true;
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      // Only its own two files load; WebRTC itself is not a web request.
      ses.webRequest.onBeforeRequest((details, callback) => {
        let ok = false;
        try {
          ok = isInsideRelayDir(details.url);
        } catch {
          ok = false;
        }
        if (!ok) log(`relay window: blocked request to ${details.url.slice(0, 80)}`);
        callback({ cancel: !ok });
      });
    }
    return ses;
  }

  function open() {
    const w = new BrowserWindow({
      show: false,
      width: 200,
      height: 100,
      skipTaskbar: true,
      focusable: false,
      title: 'FastCompute relay',
      webPreferences: {
        preload: path.join(RELAY_DIR, 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        session: relaySession(),
        backgroundThrottling: false,
        devTools: false,
        disableDialogs: true,
        spellcheck: false,
      },
    });
    win = w;
    const wc = w.webContents;
    const forget = () => {
      if (win === w) {
        win = null;
        ready = null;
      }
    };
    wc.on('render-process-gone', (_e, details) => {
      log(`relay window stopped (${details.reason})`);
      forget();
      if (!w.isDestroyed()) w.destroy();
    });
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('console-message', (e) => {
      if (e.level === 'warning' || e.level === 'error') log(`relay window ${e.level}: ${e.message}`);
    });
    w.on('closed', forget);
    ready = Promise.race([
      w.loadFile(path.join(RELAY_DIR, 'relay.html')).then(() => w),
      new Promise((_, reject) => setTimeout(() => reject(new Error('the relay window did not start')), LOAD_TIMEOUT_MS)),
    ]).catch((e) => {
      forget();
      if (!w.isDestroyed()) w.destroy();
      throw e;
    });
    return ready;
  }

  /** Opens the window if needed and gives the engine (a utility process) a new MessagePort to it. */
  async function start(engineProc) {
    if (!engineProc) throw new Error('FastCompute is restarting. Try again in a moment.');
    await app.whenReady();
    const w = await (win && !win.isDestroyed() && ready ? ready : open());
    const { port1, port2 } = new MessageChannelMain();
    w.webContents.postMessage('fc-relay:port', null, [port2]);
    engineProc.postMessage({ type: 'relay-port' }, [port1]);
    return null;
  }

  function close() {
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
    ready = null;
  }

  return { start, close };
}

module.exports = { createRelayRunner };
