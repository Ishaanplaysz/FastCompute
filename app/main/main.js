'use strict';
// Dev runs keep dependencies outside the repo (see scripts/dev.mjs). Electron processes ignore NODE_PATH
// at startup, so load it explicitly (and find the dev folder by itself when started from a shortcut).
// The installed app has its own packages and never loads anything from elsewhere (app/guard/check.js).
if (!require('electron').app.isPackaged) {
  const devModules = require('node:path').join(process.env.LOCALAPPDATA || '', 'FastCompute', 'dev', 'node_modules');
  if (!process.env.NODE_PATH && require('node:fs').existsSync(devModules)) process.env.NODE_PATH = devModules;
  if (process.env.NODE_PATH) require('node:module').Module._initPaths();
}
// Electron main process: the window (UI), the engine in a utility process, a tray icon, and the
// services the engine asks for (file dialogs, Windows-protected secrets, GPU worker, start with Windows).
//
//   electron . [--profile=<name>] [--hidden]
//   --profile lets two copies run side by side for testing (each has its own data and sign-in).
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {
  app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, nativeTheme, net: electronNet, protocol, safeStorage, session, shell, utilityProcess,
} = require('electron');
const { registerSchemes, handleProtocol, setUiPermissions } = require('./protocol');
const hotfix = require('./hotfix-boot').get(); // set up by app/main/boot.js before anything else was loaded
const { METHOD_NAMES } = require('../shared/contract');
const { mergeConfig } = require('../../engine/defaults');

const ROOT = path.join(__dirname, '..', '..');
const ALLOWED = new Set(METHOD_NAMES);
const profileArg = process.argv.find((a) => a.startsWith('--profile='));
const PROFILE = (profileArg ? profileArg.slice('--profile='.length) : 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'default';
const START_HIDDEN = process.argv.includes('--hidden');
const DATA_ROOT = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'FastCompute');
const DEFAULT_HUB = 'ws://127.0.0.1:8787';

app.setPath('userData', path.join(DATA_ROOT, 'electron', PROFILE));
app.setAppUserModelId('FastCompute');
// Direct lines (engine/net/relay.js, Private mode off) offer this PC's real local addresses instead of the random
// ".local" names Chromium hides them behind, so two PCs on the same home network find each other without going round
// the router. (Relay links never send these addresses: relay.js strips them.)
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
registerSchemes(protocol);

let win = null;
let tray = null;
let engineProc = null;
let engineStarted = null; // promise, resolves when the engine says "started"
let markStarted = null;
let hubProc = null;
let quitting = false;
let engineStopped = false;
let lastState = null;
let gpuRunner = null;
let relayRunner = null;
const pending = new Map();
let nextId = 1;

// ---------------------------------------------------------------------------- logging

const logDir = path.join(DATA_ROOT, 'logs');
const logFile = path.join(logDir, `${PROFILE}.log`);
fs.mkdirSync(logDir, { recursive: true });
try {
  if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, `${logFile}.old`);
} catch {
  // no log yet
}
function log(line) {
  const text = `${new Date().toISOString()} ${line}\n`;
  fs.appendFile(logFile, text, () => {});
  if (!app.isPackaged && process.stdout.writable) {
    try {
      process.stdout.write(`[${PROFILE}] ${line}\n`);
    } catch {
      // the console that started us is gone
    }
  }
}
// If the console that started the app closes, writing to it fails: ignore that instead of crashing.
process.stdout.on?.('error', () => {});
process.stderr.on?.('error', () => {});
process.on('uncaughtException', (err) => log(`uncaught: ${err.stack || err.message}`));
process.on('unhandledRejection', (err) => log(`unhandled: ${err?.stack || err}`));
hotfix.setLog(log);

// ---------------------------------------------------------------------------- hotfix on trial

// A hotfix that was just put in (app/main/hotfix-boot.js) stays only when FastCompute runs fine with it: the engine
// started, the window talked to it and nothing broke for 15 seconds. Two engine crashes, a broken window or no start
// within 5 minutes take it back out, and FastCompute starts again as it was before. Closing FastCompute normally
// (Quit, or Windows shutting down) during the trial does not count as a failed start (only crashes do).
const trial = hotfix.status().trial;
const TRIAL_OK_MS = 15 * 1000;
const TRIAL_START_MS = 5 * 60 * 1000;
let trialFailures = 0;
let trialEngineUp = false;
let trialUiUp = false;
let trialOkTimer = null;
let trialDone = !trial;
if (trial) {
  log(`hotfix ${trial.number}: on trial (start ${trial.boots})`);
  setTimeout(() => {
    if (!trialDone && !(trialEngineUp && trialUiUp)) undoHotfix('FastCompute did not start within 5 minutes');
  }, TRIAL_START_MS).unref?.();
}
function trialProgress(what) {
  if (trialDone) return;
  if (what === 'engine') trialEngineUp = true;
  if (what === 'ui') trialUiUp = true;
  if (trialEngineUp && trialUiUp && !trialOkTimer) {
    trialOkTimer = setTimeout(() => {
      if (trialDone) return;
      trialDone = true;
      hotfix.markOk();
    }, TRIAL_OK_MS);
  }
}
function trialFailed(reason, { now = false } = {}) {
  if (trialDone || globalThis.__fcGuard?.stopping) return false; // (a changed file is not the hotfix's fault)
  trialFailures += 1;
  log(`hotfix ${trial.number}: ${reason} (${trialFailures})`);
  if (now || trialFailures >= 2) {
    undoHotfix(reason);
    return true;
  }
  return false;
}
function undoHotfix(reason) {
  if (trialDone) return;
  trialDone = true;
  clearTimeout(trialOkTimer);
  restartApp({ afterEngineStopped: () => hotfix.rollback(reason) });
}
// A normal close while the hotfix is on trial: this start does not count against it, but only if FastCompute really
// started with it (the engine and the window were up, nothing failed) and only the 15-second wait was cut short. A
// start that never worked still counts, so a hotfix that breaks the start is taken out after a few tries.
function trialCleanExit() {
  if (!trial || trialDone || trialFailures > 0 || !(trialEngineUp && trialUiUp)) return;
  trialDone = true;
  clearTimeout(trialOkTimer);
  hotfix.cleanExit();
}

// ---------------------------------------------------------------------------- config + local test hub

function readConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'config.json'), 'utf8'));
  } catch {
    // no config file: use the built-in defaults
  }
  const config = mergeConfig(file);
  // Installed app (FastCompute-Setup.exe): Tor, QEMU and the mini-PC base image sit next to FastCompute.exe,
  // and Google sign-in uses the app's own OAuth client file. config.json still wins when it sets them.
  if (app.isPackaged) {
    const near = (name) => {
      const p = path.join(path.dirname(process.execPath), name);
      return fs.existsSync(p) ? p : null;
    };
    if (!config.vendorDir && near('vendor')) config.vendorDir = near('vendor');
    if (!config.googleClientFile && near('google-client.json')) config.googleClientFile = near('google-client.json');
    if (config.vendorDir) process.env.FASTCOMPUTE_VENDOR = config.vendorDir;
    if (near('images')) process.env.FASTCOMPUTE_IMAGES = near('images');
  }
  return config;
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.connect(port, host);
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(800, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

// Without a cloud hub configured, run the local test hub on this PC (so the app works out of the box).
async function ensureLocalHub(config) {
  const hub = config.hub || { mode: 'local', url: DEFAULT_HUB };
  if (hub.mode !== 'local' || hub.autoStart === false) return;
  const url = new URL(hub.url || DEFAULT_HUB);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return;
  const port = Number(url.port) || 8787;
  if (await portOpen(port)) return;
  const args = ['--port', String(port)];
  // Google sign-in: the hub only accepts Google tokens that were made for our app.
  if (config.googleClientFile) {
    try {
      const json = JSON.parse(fs.readFileSync(config.googleClientFile, 'utf8'));
      const id = (json.installed || json.web || {}).client_id;
      if (id) args.push('--google-client-id', id);
    } catch (e) {
      log(`google client file: ${e.message}`);
    }
  }
  log(`starting the local test hub on port ${port}`);
  hubProc = forkChecked(path.join(ROOT, 'hub-local', 'server.js'), args, {
    serviceName: 'FastCompute test hub', stdio: 'pipe',
  });
  hubProc.stdout?.on('data', (d) => log(`hub: ${String(d).trim()}`));
  hubProc.stderr?.on('data', (d) => log(`hub: ${String(d).trim()}`));
  hubProc.on('exit', (code) => {
    log(`hub exited (${code})`);
    hubProc = null;
    if (globalThis.__fcGuard && code === globalThis.__fcGuard.exitCode) globalThis.__fcGuard.childStopped('the local test hub');
  });
  for (let i = 0; i < 60 && !(await portOpen(port)); i += 1) await new Promise((r) => setTimeout(r, 250));
}

// ---------------------------------------------------------------------------- engine process

// The installed app starts the engine and the local hub behind its tamper lock (app/guard/child.js), which checks every
// file they load. A dev copy has no lock (globalThis.__fcGuard is set by app/guard/guard.js only).
function forkChecked(file, args, options) {
  const guard = globalThis.__fcGuard;
  if (!guard) return utilityProcess.fork(file, args, options);
  return utilityProcess.fork(guard.childModule, guard.childArgs(file, args), options);
}

function startEngine() {
  engineStarted = new Promise((resolve) => { markStarted = resolve; });
  const overrides = engineOverrides(); // before fork: readConfig also sets the vendor/images env the engine inherits
  log(`engine overrides: ${Object.keys(overrides).join(', ') || 'none'}`);
  engineProc = forkChecked(path.join(ROOT, 'engine', 'main.js'), [], { serviceName: 'FastCompute engine', stdio: 'pipe' });
  engineProc.stdout?.on('data', (d) => log(`engine: ${String(d).trim()}`));
  engineProc.stderr?.on('data', (d) => log(`engine: ${String(d).trim()}`));
  engineProc.on('message', onEngineMessage);
  engineProc.on('exit', (code) => {
    log(`engine exited (${code})`);
    engineProc = null;
    for (const p of pending.values()) p.reject(new Error('FastCompute restarted. Please try again.'));
    pending.clear();
    const guard = globalThis.__fcGuard;
    if (guard && (code === guard.exitCode || guard.stopping)) {
      // one of the engine's files was changed: FastCompute says so and closes (never started again)
      if (code === guard.exitCode) guard.childStopped('the engine');
      return;
    }
    if (!quitting && trialFailed(`the engine stopped (${code})`)) return;
    if (!quitting) setTimeout(startEngine, 2000);
  });
  engineProc.postMessage({ type: 'init', profile: PROFILE, config: { ...overrides, packaged: app.isPackaged } });
}

// The engine reads config.json by itself, so the installed app's own files (see readConfig) are handed over here.
function engineOverrides() {
  if (!app.isPackaged) return {};
  const config = readConfig();
  const out = {};
  for (const key of ['vendorDir', 'googleClientFile']) if (config[key]) out[key] = config[key];
  return out;
}

function onEngineMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'event':
      if (msg.name === 'state') {
        lastState = msg.data;
        updateTray();
      }
      if (win && !win.isDestroyed()) win.webContents.send('fc:event', msg.name, msg.data);
      break;
    case 'result': {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
      break;
    }
    case 'bridge':
      handleBridge(msg).then(
        (result) => engineProc?.postMessage({ type: 'bridge-result', id: msg.id, result: result ?? null }),
        (err) => engineProc?.postMessage({ type: 'bridge-result', id: msg.id, error: err.message || String(err) }),
      );
      break;
    case 'log':
      log(`engine: ${msg.line}`);
      break;
    case 'started':
      log('engine started');
      markStarted?.();
      trialProgress('engine');
      break;
    case 'fatal':
      log(`engine failed to start: ${msg.error}`);
      if (trialFailed(`the engine could not start: ${msg.error}`, { now: true })) break;
      dialog.showErrorBox('FastCompute could not start', String(msg.error));
      break;
    default:
  }
}

async function callEngine(method, params) {
  await Promise.race([engineStarted, new Promise((r) => setTimeout(r, 60000))]);
  return new Promise((resolve, reject) => {
    if (!engineProc) {
      reject(new Error('FastCompute is restarting. Try again in a moment.'));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('That took too long. Please try again.'));
    }, 15 * 60 * 1000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    engineProc.postMessage({ type: 'call', id, method, params: params ?? {} });
  });
}

function stopEngine() {
  return new Promise((resolve) => {
    if (!engineProc) {
      resolve();
      return;
    }
    const proc = engineProc;
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // already gone
      }
      resolve();
    }, 30000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.postMessage({ type: 'stop' });
  });
}

// ---------------------------------------------------------------------------- services for the engine

function getGpuRunner() {
  if (!gpuRunner) {
    try {
      gpuRunner = require('./gpu-runner').createGpuRunner({ log: (l) => log(`gpu: ${l}`) });
    } catch (e) {
      log(`gpu runner unavailable: ${e.message}`);
      gpuRunner = { info: async () => ({ supported: false, name: null }), run: async () => { throw new Error('GPU jobs are not available on this PC.'); }, close() {} };
    }
  }
  return gpuRunner;
}

const parentWin = () => (win && !win.isDestroyed() ? win : undefined);

async function handleBridge({ op, args = {} }) {
  switch (op) {
    case 'openExternal': {
      const url = String(args.url || '');
      if (!/^https:\/\/[^\s]+$/.test(url)) throw new Error('only https links can be opened');
      await shell.openExternal(url);
      return null;
    }
    case 'pickFolder': {
      const r = await dialog.showOpenDialog(parentWin(), { title: args.title || 'Pick a folder', properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? null : r.filePaths[0] || null;
    }
    case 'pickFiles': {
      const r = await dialog.showOpenDialog(parentWin(), { title: args.title || 'Pick files', properties: ['openFile', 'multiSelections'] });
      return r.canceled ? [] : r.filePaths;
    }
    case 'pickSaveFile': {
      const name = path.basename(String(args.defaultPath || 'file'));
      const r = await dialog.showSaveDialog(parentWin(), { title: args.title || 'Save', defaultPath: path.join(app.getPath('downloads'), name) });
      return r.canceled ? null : r.filePath || null;
    }
    case 'openPath': {
      const p = String(args.path || '');
      if (!path.isAbsolute(p) || !fs.existsSync(p)) throw new Error('That folder does not exist.');
      const err = await shell.openPath(p);
      if (err) throw new Error(err);
      return null;
    }
    case 'showItem':
      shell.showItemInFolder(String(args.path || ''));
      return null;
    case 'protect':
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows secret storage is not available');
      return safeStorage.encryptString(String(args.text)).toString('base64');
    case 'unprotect':
      try {
        return safeStorage.decryptString(Buffer.from(String(args.blob), 'base64'));
      } catch (e) {
        // "unreadable:" = Windows can't open this blob at all (not a passing problem): the engine then starts with a new
        // key instead of not starting (engine/profile.js unlockSecrets).
        throw new Error(safeStorage.isEncryptionAvailable() ? `unreadable: ${e.message}` : e.message);
      }
    case 'gpuRun':
      return getGpuRunner().run(args);
    case 'gpuInfo':
      return getGpuRunner().info();
    // The private relay (engine/net/relay.js): opens the hidden WebRTC window and sends the engine a MessagePort to it.
    case 'relayStart':
      if (!relayRunner) relayRunner = require('./relay-runner').createRelayRunner({ log: (l) => log(`relay: ${l}`) });
      return relayRunner.start(engineProc);
    case 'setLoginItem': {
      const extra = ['--hidden', `--profile=${PROFILE}`];
      app.setLoginItemSettings(app.isPackaged
        ? { openAtLogin: !!args.enabled, args: extra }
        : { openAtLogin: !!args.enabled, path: process.execPath, args: [ROOT, ...extra] });
      return null;
    }
    case 'openMail': {
      const url = String(args.url || '');
      if (!/^mailto:Support\.FastCompute@gmail\.com(\?subject=[^\s]*)?$/i.test(url)) throw new Error('only the FastCompute support address can be opened');
      await shell.openExternal(url);
      return null;
    }
    // A checked update installer (downloaded by the engine into DATA_ROOT\updates): a small hidden helper waits until
    // this app has fully closed (mini-PCs and Tor stopped), then runs the installer, which opens FastCompute again.
    case 'installUpdate': {
      const installer = path.resolve(String(args.installer || ''));
      const dir = path.join(DATA_ROOT, 'updates');
      if (path.dirname(installer).toLowerCase() !== dir.toLowerCase() || !/^FastCompute-Setup-V[\d.]+\.exe$/i.test(path.basename(installer))
        || !fs.existsSync(installer)) {
        throw new Error('That update file is not right.');
      }
      log(`update: installing ${path.basename(installer)} after the app closes`);
      const q = (s) => s.replace(/'/g, "''");
      const helper = `$ErrorActionPreference = 'SilentlyContinue'; Wait-Process -Id ${process.pid} -Timeout 300; Start-Sleep -Seconds 2; `
        + `Start-Process -FilePath '${q(installer)}' -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/UPDATE=1'`;
      // The helper must outlive this app. Electron ends its own child processes when it quits, and a "detached"
      // PowerShell never starts at all (it has no console). So a short PowerShell starts a second, hidden one that is
      // not ours, and only after that has happened does the app quit.
      const encoded = Buffer.from(helper, 'utf16le').toString('base64');
      const starter = "Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList "
        + `'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'`;
      const { spawn } = require('node:child_process');
      await new Promise((resolve, reject) => {
        const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', starter],
          { stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => {
          p.kill();
          reject(new Error('The update could not start. Please try again.'));
        }, 25000);
        p.once('error', (e) => {
          clearTimeout(timer);
          reject(new Error(`The update could not start: ${e.message}`));
        });
        p.once('exit', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error('The update could not start. Please try again.'));
        });
      });
      log('update: the installer starts as soon as FastCompute has closed');
      setTimeout(() => {
        quitting = true;
        app.quit();
      }, 500);
      return null;
    }
    // The engine downloaded and checked a hotfix (engine/hotfix.js) and nobody is using this PC: start FastCompute
    // again; app/main/boot.js puts the fix in at that start, before any of its files is loaded.
    case 'restartForHotfix': {
      if (!hotfix.status().enabled) throw new Error('Hotfixes only go in in the installed FastCompute.');
      const n = Number(args.number) || 0;
      log(`hotfix ${n}: restarting FastCompute to put it in`);
      setTimeout(() => restartApp(), 300);
      return null;
    }
    default:
      throw new Error(`unknown bridge op ${op}`);
  }
}

// ---------------------------------------------------------------------------- window + tray

// The FastCompute logo (the blue "F" mark) for the window, taskbar and tray; null if the image is missing.
function logoIcon(size) {
  const file = path.join(__dirname, '..', 'ui', 'img', size <= 32 ? 'logo-mark-32.png' : 'logo-mark.png');
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return null;
    return size <= 32 ? img : img.resize({ width: size, height: size, quality: 'best' });
  } catch {
    return null;
  }
}

// A small round FastCompute icon drawn in code (blue disc with a white lightning bolt).
function appIcon(size = 32) {
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const bolt = [[0.58, 0.08], [0.25, 0.55], [0.48, 0.55], [0.40, 0.92], [0.75, 0.42], [0.52, 0.42], [0.62, 0.08]];
  const inBolt = (x, y) => {
    let inside = false;
    for (let i = 0, j = bolt.length - 1; i < bolt.length; j = i++) {
      const [xi, yi] = bolt[i];
      const [xj, yj] = bolt[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const d = Math.hypot(x - c, y - c);
      const i = (y * size + x) * 4;
      if (d > size / 2) continue;
      const white = inBolt((x + 0.5) / size, (y + 0.5) / size);
      buf[i] = white ? 255 : 0xf7; // B
      buf[i + 1] = white ? 255 : 0x8c; // G
      buf[i + 2] = white ? 255 : 0x3b; // R
      buf[i + 3] = d > size / 2 - 1 ? 160 : 255;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function keepRunningInBackground() {
  const s = lastState;
  if (!s || !s.user) return false;
  const sharing = s.sharing && ['minipc', 'storage', 'gpu'].some((k) => s.sharing[k]?.enabled);
  const renting = (s.rentals || []).some((r) => !['ended', 'out_of_credit'].includes(r.state));
  return !!(sharing || renting);
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function updateTray() {
  if (!tray) return;
  const s = lastState;
  const credits = s?.user ? `${s.user.credits} credits` : 'Not signed in';
  const sharing = s?.sharing && ['minipc', 'storage', 'gpu'].some((k) => s.sharing[k]?.enabled);
  tray.setToolTip(`FastCompute: ${credits}${sharing ? ', sharing' : ''}`);
}

function createTray() {
  tray = new Tray(logoIcon(32) || appIcon(32));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open FastCompute', click: showWindow },
    { type: 'separator' },
    { label: 'Quit (stops sharing)', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
  updateTray();
}

let trayHintShown = false;
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 620,
    show: false,
    backgroundColor: '#0d1117',
    title: PROFILE === 'default' ? 'FastCompute' : `FastCompute (${PROFILE})`,
    icon: logoIcon(256) || appIcon(64),
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#010409', symbolColor: '#e6edf3', height: 36 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('fc://app/')) e.preventDefault();
  });
  win.once('ready-to-show', () => {
    if (!START_HIDDEN) win.show();
  });
  win.webContents.on('render-process-gone', (_e, details) => trialFailed(`the window stopped (${details?.reason || 'unknown'})`));
  win.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (isMainFrame) trialFailed(`the window did not load (${desc || code})`, { now: true });
  });
  win.on('close', (e) => {
    if (quitting || !keepRunningInBackground()) return;
    e.preventDefault();
    win.hide();
    if (!trayHintShown && tray) {
      trayHintShown = true;
      tray.displayBalloon?.({ title: 'FastCompute is still running', content: 'Your sharing and rentals keep going. Right-click the tray icon to quit.' });
    }
  });
  // Windows is shutting down or signing out (it may not wait for a normal quit): not a failed start of a hotfix.
  win.on('session-end', () => trialCleanExit());
  win.loadURL('fc://app/index.html');
}

// ---------------------------------------------------------------------------- IPC from the UI

ipcMain.handle('fc:call', async (event, method, params) => {
  const url = event.senderFrame?.url || '';
  if (!url.startsWith('fc://app/')) throw new Error('not allowed');
  if (!ALLOWED.has(method)) throw new Error(`unknown method ${method}`);
  trialProgress('ui'); // the window's code runs (a hotfix on trial)
  return callEngine(method, params);
});

// ---------------------------------------------------------------------------- "Starting your computer" windows

// One small window per starting mini-PC (boot.html?id=<rentalId>): its start progress and its screen while it starts.
// When it is ready, the main window opens the computer (terminal or Ubuntu desktop) and the small window closes.
// Closing it does not stop the computer. Ops (window.fc.window(op, args)):
//   openBoot { rentalId }      opens (or brings to the front) the window for that mini-PC
//   openComputer { rentalId, auto }  shows the main window and asks it to open that computer (event 'app.openComputer';
//                              auto = the window's own timer: skipped there if the user already opened that computer)
//   close                      closes the calling "Starting your computer" window
const bootWins = new Map(); // rentalId -> BrowserWindow
const cleanRentalId = (v) => (typeof v === 'string' && /^[\w-]{1,80}$/.test(v) ? v : null);

function openBootWindow(rentalId) {
  const old = bootWins.get(rentalId);
  if (old && !old.isDestroyed()) {
    if (old.isMinimized()) old.restore();
    old.show();
    old.focus();
    return;
  }
  const bw = new BrowserWindow({
    width: 900,
    height: 640,
    minWidth: 620,
    minHeight: 480,
    show: false,
    backgroundColor: '#0d1117',
    title: 'Starting your computer',
    icon: logoIcon(256) || appIcon(64),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  bw.removeMenu();
  bw.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  bw.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('fc://app/')) e.preventDefault();
  });
  bw.once('ready-to-show', () => bw.show());
  bw.on('closed', () => {
    if (bootWins.get(rentalId) === bw) bootWins.delete(rentalId);
  });
  bootWins.set(rentalId, bw);
  bw.loadURL(`fc://app/boot.html?id=${encodeURIComponent(rentalId)}`);
}

function openComputerInMain(rentalId, auto) {
  const fresh = !win || win.isDestroyed();
  showWindow();
  const send = () => {
    if (win && !win.isDestroyed()) win.webContents.send('fc:event', 'app.openComputer', { rentalId, auto: auto === true });
  };
  if (fresh || win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
}

ipcMain.handle('fc:window', async (event, op, args) => {
  const url = event.senderFrame?.url || '';
  if (!url.startsWith('fc://app/')) throw new Error('not allowed');
  const a = args && typeof args === 'object' ? args : {};
  switch (op) {
    case 'openBoot': {
      const id = cleanRentalId(a.rentalId);
      if (!id) throw new Error('unknown computer');
      openBootWindow(id);
      return null;
    }
    case 'openComputer': {
      const id = cleanRentalId(a.rentalId);
      if (!id) throw new Error('unknown computer');
      openComputerInMain(id, a.auto === true);
      return null;
    }
    case 'close': {
      const bw = BrowserWindow.fromWebContents(event.sender);
      if (bw && [...bootWins.values()].includes(bw)) setTimeout(() => !bw.isDestroyed() && bw.close(), 0);
      return null;
    }
    default:
      throw new Error(`unknown window op ${op}`);
  }
});

// ---------------------------------------------------------------------------- removed features

// Turbo (removed in V0.0.1.7) could add "Compute on FastCompute" to the Explorer right-click menu of every file.
// Take that entry away for people who had turned it on (it only lives in this Windows user's registry).
function removeOldTurboMenu() {
  if (process.platform !== 'win32') return;
  const { execFile } = require('node:child_process');
  const key = 'HKCU\\Software\\Classes\\*\\shell\\FastComputeTurbo';
  execFile('reg.exe', ['query', key], { windowsHide: true }, (err) => {
    if (err) return; // not there: nothing to do
    execFile('reg.exe', ['delete', key, '/f'], { windowsHide: true }, (e) => {
      log(e ? `could not remove the old Turbo right-click menu: ${e.message}` : 'removed the old Turbo right-click menu');
    });
  });
}

// ---------------------------------------------------------------------------- app lifecycle

// Starts FastCompute again: stops everything like a normal quit (mini-PCs keep their disks), runs afterEngineStopped
// (a hotfix being taken back out) and opens again, hidden when the window was not showing.
let afterStop = null;
function restartApp({ afterEngineStopped = null } = {}) {
  afterStop = afterEngineStopped;
  const args = app.isPackaged ? [] : [ROOT];
  if (PROFILE !== 'default') args.push(`--profile=${PROFILE}`);
  if (!win || win.isDestroyed() || !win.isVisible()) args.push('--hidden');
  app.relaunch({ args });
  quitting = true;
  app.quit();
}

if (!app.hasSingleInstanceLock() && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });
  app.whenReady().then(async () => {
    log(`FastCompute starting (profile ${PROFILE})`);
    nativeTheme.themeSource = 'dark';
    handleProtocol(protocol, electronNet);
    setUiPermissions(session.defaultSession, () => win?.webContents);
    await ensureLocalHub(readConfig()).catch((e) => log(`local hub: ${e.message}`));
    startEngine();
    createTray();
    createWindow();
    removeOldTurboMenu();
  });

  app.on('window-all-closed', () => {
    if (!keepRunningInBackground()) {
      quitting = true;
      app.quit();
    }
  });

  app.on('before-quit', (e) => {
    quitting = true;
    trialCleanExit();
    if (engineStopped) return;
    e.preventDefault();
    stopEngine().finally(() => {
      engineStopped = true;
      if (afterStop) {
        try {
          afterStop();
        } catch (err) {
          log(`after stop: ${err.message}`);
        }
        afterStop = null;
      }
      try {
        gpuRunner?.close();
      } catch {
        // ignore
      }
      try {
        relayRunner?.close();
      } catch {
        // ignore
      }
      try {
        hubProc?.kill();
      } catch {
        // ignore
      }
      tray?.destroy();
      app.quit();
    });
  });
}
