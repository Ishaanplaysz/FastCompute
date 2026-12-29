'use strict';
// Private v5 lab: Node owns the lease. The hidden Electron child gets only the screen URL over IPC.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function screenUrl(url) {
  const match = typeof url === 'string' && /^ws:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/[A-Za-z0-9_-]{32}$/.exec(url);
  if (!match || Number(match[1]) > 65535) throw new Error('Expected a private loopback screen.');
  return url;
}

async function within(promise, ms, stage) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`GPU-PV viewer timed out: ${stage}.`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function exerciseViewer(screen, endRental) {
  const url = screenUrl(screen?.url);
  if (screen.fixedPixels !== true || screen.fastInput !== true || typeof endRental !== 'function') {
    throw new Error('Expected a fixed-pixel GPU-PV trial and rental stop callback.');
  }
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-pv-screen-'));
  try {
    const { NODE_PATH, PATH, SystemRoot, USERPROFILE } = process.env;
    const child = spawn(require('electron'), [__filename, `--user-data-dir=${profile}`,
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'], {
      env: { NODE_PATH, PATH, SystemRoot, USERPROFILE, APPDATA: profile, LOCALAPPDATA: profile, TMP: profile, TEMP: profile },
      windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const proof = Promise.withResolvers();
    const failed = () => proof.reject(new Error('GPU-PV viewer stopped before completing the proof.'));
    // Parent-initiated IPC disconnect can suppress 'close'; 'exit' still means the process is gone.
    const closed = new Promise((resolve) => {
      child.once('exit', resolve);
      child.once('close', resolve);
    });
    closed.then(failed);
    child.on('error', failed);
    child.once('message', proof.resolve);
    try {
      child.send(url, (error) => { if (error) failed(); });
      const digest = await within(proof.promise, 55000, 'capture');
      if (!child.connected || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new Error('Invalid GPU-PV viewer proof.');
      }
      const started = Date.now();
      try {
        await within(endRental(), 10000, 'ending the rental');
      } catch {
        throw new Error('Could not end the GPU-PV rental.');
      }
      child.send(started);
      if (await within(closed, 5000, 'disconnect') !== 0) throw new Error('Rental end did not disconnect the viewer.');
      return digest;
    } finally {
      if (child.connected) child.disconnect();
      const force = setTimeout(() => child.kill(), 1000);
      try { await within(closed, 4000, 'shutdown'); } finally { clearTimeout(force); }
    }
  } finally {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

// Runs in desktop.html. Match gpu-pv-play.py's verify_board and verify_scene on the displayed canvas.
async function play(url) {
  let state = 'starting';
  const closed = Promise.withResolvers();
  async function wait(read) {
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline && state !== 'failed' && state !== 'disconnected') {
      const result = read();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('Missing viewer state.');
  }
  await wait(() => window.fcDesktop?.connect);
  window.fcDesktop.connect(url, ({ type }) => {
    if (type === 'clipboard') return;
    state = type;
    if (type === 'disconnected') closed.resolve(Date.now());
    if (type === 'failed') closed.resolve(0);
  }, true, { fixedPixels: true });
  const canvas = await wait(() => state === 'connected' && document.querySelector('#screen canvas'));
  const ctx = canvas.getContext('2d');
  const frame = (matches) => wait(() => {
    if (canvas.width !== 320 || canvas.height !== 200) return;
    const data = ctx.getImageData(0, 0, 320, 200).data;
    return matches(data) && data;
  });

  let player = 36;
  const charges = new Set([2, 23, 40]);
  function board(data) {
    const rgb = (x, y) => data.subarray((y * 320 + x) * 4, (y * 320 + x) * 4 + 3);
    for (let i = 0; i < 45; i++) {
      const [r, g, b] = rgb(32 + 32 * (i % 9), 51 + 32 * Math.floor(i / 9));
      if ((r < 140 && g > 215 && b > 115) !== (i === player) ||
          (r > 235 && g > 150 && b < 150) !== charges.has(i)) return false;
    }
    for (let i = 0; i < 3; i++) {
      const [r, g, b] = rgb(27 + 26 * i, 15);
      if ((r > 235 && g > 150 && b < 60) !== (i < 3 - charges.size)) return false;
    }
    return true;
  }
  function orbit(data) {
    let light = 0, shadow = 0;
    const sea = new Set();
    for (let y = 30; y < 200; y++) {
      for (let x = 0; x < 320; x++) {
        const p = (y * 320 + x) * 4, r = data[p], g = data[p + 1], b = data[p + 2];
        if (x >= 150 && x < 182 && y < 76 && r > 150 && r > g && g > b) light++;
        if (x >= 200 && x < 221 && y >= 41 && y < 84 && Math.max(r, g, b) < 100) shadow++;
        if (y >= 144) sea.add((r << 16) | (g << 8) | b);
      }
    }
    return light >= 750 && shadow >= 400 && sea.size >= 400;
  }
  function press(key) {
    const code = key === 'Enter' ? key : `Key${key.toUpperCase()}`;
    for (const type of ['keydown', 'keyup']) {
      canvas.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true }));
    }
  }
  const shots = [await frame(board)];
  const rect = canvas.getBoundingClientRect();
  if (rect.width !== 320 || rect.height !== 200) throw new Error('Unexpected viewer scale.');
  for (const type of ['mousedown', 'mouseup']) {
    canvas.dispatchEvent(new MouseEvent(type, { view: window, bubbles: true, cancelable: true,
      clientX: rect.left + 32, clientY: rect.top + 142, button: 0, buttons: type === 'mousedown' ? 1 : 0 }));
  }
  player -= 9;
  await frame(board);
  for (const key of 'wwwddddsssswwddwwdd') {
    press(key);
    player += { w: -9, d: 1, s: 9 }[key];
    charges.delete(player);
    const pixels = await frame(board);
    if ((charges.size === 1 && shots.length === 1) || (player === 8 && !charges.size)) shots.push(pixels);
  }
  if (shots.length !== 3) throw new Error('Circuit Run did not finish.');
  press('Enter');
  shots.push(await frame(orbit));
  window.pvScreen = { connected: () => state === 'connected', closed: closed.promise };
  return shots;
}

function contactSheet(shots) {
  if (shots.length !== 4 || shots.some((pixels) => pixels.length !== 320 * 200 * 4)) {
    throw new Error('Incomplete viewer readback.');
  }
  // Feed top-down BGRX rows directly to SHA-256, left then right. No image file or header.
  const hash = createHash('sha256');
  for (const pair of [shots.slice(0, 2), shots.slice(2)]) {
    for (let y = 0; y < 200; y++) {
      for (const pixels of pair) {
        const row = pixels.subarray(y * 1280, (y + 1) * 1280);
        for (let p = 0; p < row.length; p += 4) {
          [row[p], row[p + 2]] = [row[p + 2], row[p]];
          row[p + 3] = 255;
        }
        hash.update(row);
      }
    }
  }
  return hash.digest('hex');
}

async function viewer() {
  require('node:module')._initPaths();
  const { app, BrowserWindow, net, protocol, session } = require('electron');
  const { registerSchemes, handleProtocol, setUiPermissions } = require('../app/main/protocol');
  if (!process.connected || app.isPackaged || app.commandLine.getSwitchValue('user-data-dir') !== process.env.APPDATA) {
    throw new Error('Missing isolated viewer profile.');
  }
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  registerSchemes(protocol);
  const url = screenUrl(await new Promise((resolve) => process.once('message', resolve)));
  await app.whenReady();
  const ses = session.fromPartition('gpu-pv-screen', { cache: false });
  handleProtocol(ses.protocol, net);
  setUiPermissions(ses, () => null);
  ses.webRequest.onBeforeRequest((req, reply) => reply({ cancel: !req.url.startsWith('fc://app/') && req.url !== url }));
  const win = new BrowserWindow({
    width: 320, height: 200, frame: false, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, disableDialogs: true, backgroundThrottling: false, spellcheck: false },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.once('render-process-gone', () => app.exit(1));
  await win.loadURL('fc://app/desktop.html');
  const digest = contactSheet(await wc.executeJavaScript(`(${play})(${JSON.stringify(url)})`));
  if (!await wc.executeJavaScript('window.pvScreen.connected()')) throw new Error('Early viewer disconnect.');
  // The cut can arrive while the parent is still awaiting endRental. Require both signals, in order.
  const ending = new Promise((resolve) => process.once('message', resolve));
  process.send(digest);
  const [started, cut] = await Promise.all([ending, wc.executeJavaScript('window.pvScreen.closed')]);
  if (!Number.isSafeInteger(started) || !cut || cut < started) throw new Error('Missing rental disconnect.');
}

// Electron's development launcher imports the entry file; it isn't require.main.
if (process.versions.electron) {
  const { app } = require('electron');
  process.once('error', () => app.exit(1));
  process.once('disconnect', () => app.exit(1));
  setTimeout(() => app.exit(1), 72000);
  viewer().then(() => app.exit(0), () => app.exit(1));
}

module.exports = { exerciseViewer };
