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
const os = require('node:os');
const path = require('node:path');
const {
  app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, nativeTheme, net: electronNet, protocol, safeStorage, session, shell, utilityProcess,
} = require('electron');
const { registerSchemes, handleProtocol, setUiPermissions } = require('./protocol');
const { OsStorage } = require('./os-storage');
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
const candidate = globalThis.__fcGuard?.candidate;
const gpuPv = globalThis.__fcGuard?.gpuPv;
const appLabel = candidate ? `FastCompute Candidate ${candidate.id.slice(0, 8)}` : 'FastCompute';

app.setPath('userData', path.join(DATA_ROOT, 'electron', PROFILE));
app.setAppUserModelId(candidate ? `FastCompute.Candidate.${candidate.id}` : 'FastCompute');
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
let engineStopping = false;
let engineStopped = false;
let lastState = null;
let gpuRunner = null;
let gpuPool = null;
let gpuSetupBusy = false;
let relayRunner = null;
let osStorage = null;
let storageBusy = false;
const pending = new Map();
let nextId = 1;
const desktopAudio = require('./desktop-audio').createDesktopAudio({ getWindow: () => win, callEngine, dialog });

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
function startTrialTimer() {
  if (!trial) return;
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
  if (!trial || trialDone || trialFailures > 0) return;
  if (!(trialEngineUp && trialUiUp) && !(osStorage && !osStorage.ready)) return;
  trialDone = true;
  clearTimeout(trialOkTimer);
  hotfix.cleanExit();
}

// ---------------------------------------------------------------------------- config + local test hub

function readConfig() {
  if (candidate) {
    const dir = path.dirname(process.execPath);
    process.env.FASTCOMPUTE_VENDOR = path.join(dir, 'vendor');
    process.env.FASTCOMPUTE_IMAGES = path.join(dir, 'images');
    return {
      hub: { mode: 'local', url: `ws://127.0.0.1:${candidate.port}` },
      root: DATA_ROOT, vendorDir: process.env.FASTCOMPUTE_VENDOR,
      transport: 'tcp', loopbackOnly: true, updates: false, hotfix: false,
    };
  }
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
  if (quitting) return;
  engineStarted = new Promise((resolve) => { markStarted = resolve; });
  const overrides = engineOverrides(); // before fork: readConfig also sets the vendor/images env the engine inherits
  log(`engine overrides: ${Object.keys(overrides).join(', ') || 'none'}`);
  engineProc = forkChecked(path.join(ROOT, 'engine', 'main.js'), [], {
    serviceName: 'FastCompute engine', stdio: 'pipe',
    env: { ...process.env, FASTCOMPUTE_OS_STORAGE: osStorage.folder || '' },
  });
  engineProc.stdout?.on('data', (d) => log(`engine: ${String(d).trim()}`));
  engineProc.stderr?.on('data', (d) => log(`engine: ${String(d).trim()}`));
  engineProc.on('message', onEngineMessage);
  engineProc.on('exit', (code) => {
    log(`engine exited (${code})`);
    engineProc = null;
    desktopAudio.reset();
    closeGpuPool();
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
  if (candidate) return config;
  const out = {};
  for (const key of ['vendorDir', 'googleClientFile']) if (config[key]) out[key] = config[key];
  return out;
}

function onEngineMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'event':
      if (msg.name === 'desktop.audioEnded') desktopAudio.ended(msg.data);
      if (msg.name === 'state') {
        if (lastState?.user?.id && msg.data?.user?.id !== lastState.user.id) desktopAudio.reset();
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
    case 'bridge': {
      const caller = engineProc;
      handleBridge(msg).then(
        (result) => { if (caller === engineProc) caller?.postMessage({ type: 'bridge-result', id: msg.id, result: result ?? null }); },
        (err) => { if (caller === engineProc) caller?.postMessage({ type: 'bridge-result', id: msg.id, error: err.message || String(err) }); },
      );
      break;
    }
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

// Windows may need most of an hour to turn a feature on (engine/vm/gpu-service.js waits 45 minutes).
const CALL_MS = { 'desktop.audio': 15000, 'gpuPc.setup': 50 * 60 * 1000, 'settings.enableSpeedBoost': 50 * 60 * 1000 };

async function callEngine(method, params) {
  // Audio has an open screen already; never wait for a restart or leave a startup timer per packet.
  if (method !== 'desktop.audio') await Promise.race([engineStarted, new Promise((r) => setTimeout(r, 60000))]);
  return new Promise((resolve, reject) => {
    if (!engineProc) {
      reject(new Error('FastCompute is restarting. Try again in a moment.'));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('That took too long. Please try again.'));
    }, CALL_MS[method] || 15 * 60 * 1000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    engineProc.postMessage({ type: 'call', id, method, params: params ?? {} });
  });
}

// A rented PC that is asked to turn off needs about 5 to 10 s, and the hub is told within 3 s. After this long something
// hangs, and waiting more only keeps FastCompute in the Task Manager. The person's own GPU PC may need longer.
const STOP_LIMIT_MS = 15000;
const GPU_STOP_LIMIT_MS = 90000;
const ownGpuPcOn = (s) => ['starting', 'ready', 'open', 'stopping'].includes(s?.gpuPvDesktop?.state);

async function stopEngine() {
  const proc = engineProc;
  if (!proc) return;
  const limit = gpuPv && ownGpuPcOn(lastState) ? GPU_STOP_LIMIT_MS : STOP_LIMIT_MS;
  let gone = false;
  proc.once('exit', () => { gone = true; });
  proc.postMessage({ type: 'stop' });
  // On a busy PC 'exit' can come long after the engine has ended, so this looks at the process itself too. Only a
  // hotfix that is taken back out needs 'exit': by then Windows has closed the engine's files.
  const from = performance.now();
  while (!gone && performance.now() - from < limit) {
    if (!afterStop && isGone(proc.pid)) return;
    await new Promise((next) => setTimeout(next, 50));
  }
  if (gone) return;
  log(`the engine did not stop within ${limit / 1000} s, ending it`);
  // Windows ends its helpers (QEMU, Tor) with it. What the person opened from the app (browser, VS Code) stays.
  for (let i = 0; i < 100 && !gone && !isGone(proc.pid, 'SIGKILL'); i += 1) await new Promise((next) => setTimeout(next, 50));
}

// True once this process has ended. With 'SIGKILL' it is also told to end, only ever by its PID.
function isGone(pid, signal = 0) {
  try {
    process.kill(pid, signal);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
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

function getGpuPool() {
  if (gpuPool) return gpuPool;
  if (app.isPackaged || process.platform !== 'win32' || quitting) throw new Error('Extra graphics cards need the Windows development app.');
  const config = { ...readConfig(), packaged: false };
  if (!require('../../engine/roles/common').localGpuPreview({ config, hub: config.hub }, 'multiAdapter')) {
    throw new Error('Extra graphics cards need the local adapter preview.');
  }
  const owner = engineProc;
  gpuPool = require('./gpu-pool').createGpuPool({
    app, log,
    onLost: (key) => { if (owner === engineProc) owner?.postMessage({ type: 'gpu-adapter-lost', key }); },
  });
  return gpuPool;
}

function closeGpuPool() {
  const pool = gpuPool;
  gpuPool = null;
  pool?.close().catch((e) => log(`GPU pool: ${e.message}`));
}

const parentWin = () => (win && !win.isDestroyed() ? win : undefined);

// Links that may open in the person's browser: https pages. On Discord only an invite, exactly as Discord writes it.
function mayOpen(link) {
  if (!/^https:\/\/\S+$/.test(link) || !URL.canParse(link)) return false;
  return !/(^|\.)discord\.(gg|com)\.?$/.test(new URL(link).hostname)
    || /^https:\/\/discord\.(gg|com\/invite)\/[A-Za-z0-9-]+$/.test(link);
}

async function handleBridge({ op, args = {} }) {
  switch (op) {
    case 'openExternal': {
      const url = String(args.url || '');
      if (!mayOpen(url)) throw new Error('only https links can be opened');
      await shell.openExternal(url);
      return null;
    }
    case 'pickFolder': {
      const r = await dialog.showOpenDialog(parentWin(), { title: args.title || 'Pick a folder', properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? null : r.filePaths[0] || null;
    }
    case 'pickFiles': {
      const options = args.blender
        ? { properties: ['openFile'], filters: [{ name: 'Blender project', extensions: ['blend'] }] }
        : { properties: ['openFile', 'multiSelections'] };
      const r = await dialog.showOpenDialog(parentWin(), { title: args.title || 'Pick files', ...options });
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
    case 'checkGpuPv': {
      const { checkGpuPv, gpuPvSetup } = require('./gpu-adapters');
      try {
        const [report, setup] = await Promise.all([checkGpuPv(), gpuPvSetup().catch((err) => {
          log(`GPU-PV prerequisites: ${err.message}`);
          return { status: 'unavailable' };
        })]);
        return { ...report, setup: setup.status };
      } catch (err) {
        log(`GPU-PV check: ${err.message}`);
        throw new Error('Windows could not check GPU sharing. Try again later.');
      }
    }
    case 'enableGpuPv':
      if (gpuSetupBusy) throw new Error('Windows is already setting up GPU-PV.');
      gpuSetupBusy = true;
      try {
        const result = await require('./gpu-adapters').gpuPvSetup(true);
        if (result.status === 'failed') log(`GPU-PV setup: DISM exited with ${result.code}`);
        return result;
      } catch (err) {
        log(`GPU-PV setup: ${err.message}`);
        throw new Error('Could not confirm Windows setup. Check Windows again in Settings.');
      } finally {
        gpuSetupBusy = false;
      }
    case 'gpuAdapters':
      return getGpuPool().list();
    case 'gpuAdapter':
      if (args.enabled === false) return gpuPool?.disable(args.key);
      if (args.enabled !== true) throw new Error('Choose whether to share this graphics card.');
      return getGpuPool().enable(args.key);
    case 'gpuRunAdapter':
      return getGpuPool().run(args.key, args.job);
    // The private relay (engine/net/relay.js): opens the hidden WebRTC window and sends the engine a MessagePort to it.
    case 'relayStart':
      if (!relayRunner) relayRunner = require('./relay-runner').createRelayRunner({ log: (l) => log(`relay: ${l}`) });
      return relayRunner.start(engineProc);
    case 'setLoginItem': {
      if (candidate) throw new Error('Start with Windows is off in private test builds.');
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

// Hidden GPU and relay windows can outlive the last window the user closed.
function quitIfIdle() {
  if (quitting || win || bootWins.size || keepRunningInBackground()) return;
  quitting = true;
  app.quit();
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
  const credits = s?.user ? `${Number(s.user.credits || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} credits` : 'Not signed in';
  const sharing = s?.sharing && ['minipc', 'storage', 'gpu'].some((k) => s.sharing[k]?.enabled);
  tray.setToolTip(`${appLabel}: ${credits}${sharing ? ', sharing' : ''}`);
}

// What Quit does to the people who need this PC right now, one text for each. Nobody needs it: [].
// Rentals of this person go on without the app, so they are not named.
function quitReasons(s) {
  const over = ['ended', 'out_of_credit', 'denied', 'requested'];
  const used = (s?.hosting || []).filter((r) => r.role === 'main' && !over.includes(r.state)).map((r) => r.kind);
  const reasons = [];
  if (used.some((kind) => kind !== 'storage')) {
    reasons.push(`Someone is using your PC right now. If you quit, their ${used.includes('minipc') ? 'PC' : 'GPU job'} stops and you can lose Trust Score points. `
      + 'To leave without losing points, open Share your PC, turn sharing off and pick 60 minutes.');
  }
  if (used.includes('storage')) reasons.push("Someone keeps files on your PC. If you quit, they can't open them until FastCompute runs here again.");
  const turns = (s?.rented || []).filter((r) => r.role === 'backup').map((r) => Date.parse(r.backup?.until)).filter((end) => !(end <= Date.now()));
  if (turns.length) {
    const end = Math.max(...turns.map((t) => t || 0));
    const until = end ? ` until ${new Date(end).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : '';
    reasons.push(`Your PC is a backup PC for someone${until}. If you quit before that, you can lose 3 Trust Score points, or 10 from the third time in a row.`);
  }
  if (ownGpuPcOn(s)) reasons.push('Your PC with the graphics card is running on this computer. If you quit, it turns off.');
  return reasons;
}

// Only the tray's Quit asks. Windows shutting down, updates and uninstalling end the app without a question.
let askingToQuit = false;
async function quitFromTray() {
  if (quitting || askingToQuit) return;
  const [first, ...more] = quitReasons(lastState);
  if (first) {
    askingToQuit = true;
    const [message, ...rest] = first.split(/(?<=\.) /);
    const { response } = await dialog.showMessageBox({
      type: 'warning', title: 'Quit FastCompute?', message, detail: [rest.join(' '), ...more].join('\n\n'),
      buttons: ['Keep FastCompute open', 'Quit anyway'], defaultId: 0, cancelId: 0, noLink: true,
    }).finally(() => { askingToQuit = false; });
    if (response !== 1 || quitting) return;
  }
  quitting = true;
  app.quit();
}

function createTray() {
  tray = new Tray(logoIcon(32) || appIcon(32));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Open ${appLabel}`, click: showWindow },
    { type: 'separator' },
    { label: 'Quit (stops sharing)', click: () => quitFromTray().catch((e) => log(`quit: ${e.message}`)) },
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
    title: PROFILE === 'default' ? appLabel : `${appLabel} (${PROFILE})`,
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
  if (candidate) win.on('page-title-updated', (e) => e.preventDefault());
  win.removeMenu();
  desktopAudio.watch(win);
  if (gpuPv) {
    // The GPU desktop belongs to this window, never to the background tray.
    const stopDesktop = () => {
      if (!quitting && engineProc) callEngine('gpuPv.stop', {}).catch(e => log(`GPU-PV: ${e.message}`));
    };
    win.on('close', stopDesktop);
    win.webContents.on('render-process-gone', stopDesktop);
    win.webContents.on('did-start-navigation', details => { if (details.isMainFrame) stopDesktop(); });
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (mayOpen(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('fc://app/')) e.preventDefault();
  });
  win.once('ready-to-show', () => {
    if (!START_HIDDEN || !osStorage.ready) win.show();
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
  win.on('closed', () => {
    win = null;
    quitIfIdle();
  });
  // Windows is shutting down or signing out (it may not wait for a normal quit): not a failed start of a hotfix.
  win.on('session-end', () => trialCleanExit());
  win.loadURL(osStorage.ready ? 'fc://app/index.html' : 'fc://app/os-storage.html');
}

// ---------------------------------------------------------------------------- IPC from the UI

ipcMain.handle('fc:call', async (event, method, params) => {
  const url = event.senderFrame?.url || '';
  if (!url.startsWith('fc://app/') || url === 'fc://app/os-storage.html' || !osStorage?.ready) throw new Error('not allowed');
  if (!ALLOWED.has(method)) throw new Error(`unknown method ${method}`);
  if (method.startsWith('gpuPv.') && (!gpuPv || quitting || event.sender !== win?.webContents
    || event.senderFrame !== event.sender.mainFrame || url !== 'fc://app/index.html' || event.sender.getURL() !== url
    || (method !== 'gpuPv.stop' && (!win.isVisible() || win.isMinimized())))) {
    throw new Error('Use the main window of a FastCompute build with GPU-PV.');
  }
  if (method === 'settings.enableGpuPv' && (event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame
    || url !== 'fc://app/index.html' || quitting)) throw new Error('Use the main window to set up GPU-PV.');
  trialProgress('ui'); // the window's code runs (a hotfix on trial)
  if (method === 'desktop.audio' || method === 'desktop.open' || method === 'desktop.close') return desktopAudio.call(event, method, params);
  return callEngine(method, params);
});

// Files dropped on "My safe files" (main window only). A folder or anything that is not a real file is left out.
function droppedFiles(paths) {
  return (Array.isArray(paths) ? paths : []).filter((p) => {
    try {
      return typeof p === 'string' && path.isAbsolute(p) && fs.statSync(p).isFile();
    } catch (_) {
      return false;
    }
  });
}

ipcMain.handle('fc:drop-files', async (event, paths) => {
  if (event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame
    || event.senderFrame?.url !== 'fc://app/index.html' || !osStorage?.ready || quitting) throw new Error('not allowed');
  const files = droppedFiles(paths);
  if (!files.length) throw new Error('Only files can be dropped here, not folders.');
  return callEngine('files.upload', { paths: files });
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
    quitIfIdle();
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
  if (!osStorage?.ready) {
    if (!osStorage || url !== 'fc://app/os-storage.html' || event.sender !== win?.webContents
      || event.senderFrame !== event.sender.mainFrame || storageBusy) throw new Error('not allowed');
    storageBusy = true;
    try {
      if (op === 'browseStorage' && !osStorage.view().retry) {
        const result = await dialog.showOpenDialog(win, {
          title: 'Where should FastCompute keep Ubuntu and rental disks?',
          buttonLabel: 'Choose folder', properties: ['openDirectory', 'createDirectory'],
        });
        if (!result.canceled && result.filePaths[0]) osStorage.preview(result.filePaths[0]);
      } else if (op === 'useStorage') {
        await osStorage.confirm();
        if (osStorage.ready && !quitting) await startServices();
      } else if (op !== 'storageInfo') {
        throw new Error('not allowed');
      }
      return osStorage.view();
    } finally {
      storageBusy = false;
    }
  }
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
let opensAgain = false;
function openAgain({ hidden = false } = {}) {
  if (opensAgain) return;
  opensAgain = true;
  const args = app.isPackaged ? [] : [ROOT];
  if (PROFILE !== 'default') args.push(`--profile=${PROFILE}`);
  if (hidden) args.push('--hidden');
  app.relaunch({ args });
}

function restartApp({ afterEngineStopped = null } = {}) {
  afterStop = afterEngineStopped;
  openAgain({ hidden: !win || win.isDestroyed() || !win.isVisible() });
  quitting = true;
  app.quit();
}

async function startServices() {
  startTrialTimer(); // time spent choosing a folder is not a failed hotfix
  await ensureLocalHub(readConfig()).catch((e) => log(`local hub: ${e.message}`));
  if (quitting) return;
  startEngine();
  if (!candidate) removeOldTurboMenu();
}

if (!app.hasSingleInstanceLock() && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    log(`FastCompute starting (profile ${PROFILE})`);
    nativeTheme.themeSource = 'dark';
    handleProtocol(protocol, electronNet);
    setUiPermissions(desktopAudio.permissions(session.defaultSession), () => win?.webContents);
    const root = process.env.FASTCOMPUTE_ROOT || DATA_ROOT;
    osStorage = new OsStorage(path.resolve(root, 'profiles', PROFILE), log);
    await osStorage.open({ devPaths: !app.isPackaged && !!(process.env.FASTCOMPUTE_IMAGES || process.env.FASTCOMPUTE_DOWNLOADS) });
    const install = path.dirname(process.execPath);
    if (app.isPackaged && !osStorage.readFailed && !path.relative(root, DATA_ROOT) && fs.existsSync(path.join(install, 'unins000.dat'))) {
      try {
        require('./uninstall-data').recordInstallation(osStorage.profileDir, install);
      } catch (err) {
        log(`Could not record profile ownership for uninstall: ${err.message}`);
      }
    }
    if (osStorage.ready) await startServices();
    if (quitting) return;
    createTray();
    createWindow();
    // Opened again while the last quit still finishes in the background: it starts as soon as that is done.
    app.on('second-instance', () => (quitting ? openAgain() : showWindow()));
  });

  app.on('window-all-closed', quitIfIdle);

  app.on('before-quit', (e) => {
    quitting = true;
    trialCleanExit();
    if (engineStopped) return;
    e.preventDefault();
    if (engineStopping) return;
    engineStopping = true;
    // For the person FastCompute is closed now. Turning everything off cleanly goes on without a window.
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.hide();
    tray?.destroy();
    tray = null;
    // On a busy PC Windows lets background threads wait for minutes, and FastCompute would stay in the Task Manager that
    // long. With a high priority they get their turn (measured on one PC: 10 s instead of 84 to 323 s).
    for (const { pid } of app.getAppMetrics()) {
      try {
        os.setPriority(pid, os.constants.priority.PRIORITY_HIGH);
      } catch {
        // it has ended already
      }
    }
    const from = Date.now();
    stopEngine().finally(() => {
      log(`everything stopped after ${((Date.now() - from) / 1000).toFixed(1)} s`);
      engineStopped = true;
      closeGpuPool();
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
      app.quit();
    });
  });
}
