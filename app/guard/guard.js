'use strict';
// The installed app's first file (resources\app.asar: package.json "main"). FastCompute.exe checks app.asar before it
// runs this, so the tamper lock (check.js) can't be taken out. It makes sure the app's files are the ones we shipped,
// or a signed hotfix, keeps checking every file the app loads, and then starts the app (resources\app\app\main\boot.js).
//   FastCompute.exe --fc-self-test=<result.json>   checks every file, writes the result and quits (build-installer.js)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, dialog, shell } = require('electron');
const check = require('./check');
const manifest = require('./manifest.json');

const INSTALL_DIR = path.dirname(process.execPath);
// Only the sealed candidate manifest selects this mode. Set the data root before
// the lock, Electron, the local hub or the engine can open a regular profile.
if (manifest.candidate) {
  process.env.LOCALAPPDATA = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'FastCompute-Candidates', manifest.candidate.id);
  process.env.FASTCOMPUTE_ROOT = path.join(process.env.LOCALAPPDATA, 'FastCompute');
  process.env.FASTCOMPUTE_PREPARE_IMAGES = '0';
  delete process.env.FASTCOMPUTE_HUB;
  delete process.env.FASTCOMPUTE_DOWNLOADS;
}
const DATA_ROOT = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'FastCompute');
const LOG_FILE = path.join(DATA_ROOT, 'logs', 'tamper-lock.log');
const BACKGROUND_FIRST_MS = 20_000;
const BACKGROUND_EVERY_MS = 6 * 60 * 60_000;
const TITLE = "FastCompute can't open";
const TEXT = "Some of FastCompute's files were changed, so it can't open. This keeps everyone who uses FastCompute safe.\n\n"
  + `Please download FastCompute again and install it:\n${check.DOWNLOAD_URL}`;

function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // no log: still check
  }
}

const guard = check.createGuard({ installDir: INSTALL_DIR, manifest, dataDir: path.join(DATA_ROOT, 'hotfix'), log });
const fileOf = (rel) => path.join(INSTALL_DIR, ...rel.split('/'));

// No windows, profile startup, updates or hub in the uninstaller process.
if (process.argv.includes('--fc-uninstall')) {
  let code = 1;
  try {
    if (process.argv.length !== 2 || !manifest.uninstallMutex) throw new Error('Invalid uninstall request');
    guard.installHook((problems) => console.error(check.describe(problems)));
    const helper = require(path.join(guard.appDir, 'app', 'main', 'uninstall-data.js'));
    code = helper.uninstall({ install: INSTALL_DIR, root: DATA_ROOT, manifest });
  } catch (err) {
    console.error(`Could not run uninstall cleanup: ${err.message}`);
  }
  app.exit(code);
  return;
}

// ------------------------------------------------------------------ self-test (the installer build runs it)

const selfTest = process.argv.find((a) => a.startsWith('--fc-self-test='));
if (selfTest) {
  app.setPath('userData', path.join(os.tmpdir(), `fc-self-test-${process.pid}`));
  const t0 = Date.now();
  const problems = guard.checkAllSync();
  const result = { ok: problems.length === 0, version: manifest.version, files: Object.keys(manifest.files).length, ms: Date.now() - t0, problems };
  try {
    fs.writeFileSync(selfTest.slice('--fc-self-test='.length), `${JSON.stringify(result, null, 2)}\n`);
  } catch {
    // the exit code still says it
  }
  app.exit(result.ok ? 0 : check.TAMPER_EXIT);
  return;
}

// ------------------------------------------------------------------ what happens when something was changed

let stopping = false;
let running = false; // the app is up (windows, engine): close it the normal way, so mini-PCs stop properly
// Tests (scripts/hotfix-e2e.js --tamper): no message box, FastCompute just closes with exit code 86. It still closes.
const quiet = process.env.FASTCOMPUTE_TAMPER_TEST === '1';
function tampered(problems, where) {
  log(`stopped (${where}): ${check.describe(problems)}`);
  if (stopping) return;
  stopping = true;
  // The file that was refused throws an error where it was loaded: no second error box for that.
  process.on('uncaughtException', (err) => log(`after stopping: ${err && err.message}`));
  if (quiet) {
    app.exit(check.TAMPER_EXIT);
    return;
  }
  if (!running) {
    dialog.showErrorBox(TITLE, TEXT);
    app.exit(check.TAMPER_EXIT);
    return;
  }
  dialog.showMessageBox({ type: 'error', title: TITLE, message: TITLE, detail: TEXT, buttons: ['Download FastCompute', 'Close'], defaultId: 0, noLink: true })
    .then((r) => (r.response === 0 ? shell.openExternal(check.DOWNLOAD_URL) : null))
    .catch(() => {})
    .finally(() => app.quit());
}

// Debugging switches would let someone change the app while it runs (FastCompute.exe already ignores --inspect). Also
// "-x" and "/x" (Chromium reads those too): checked on the arguments and with Chromium's own reading of them.
const debugSwitch = check.debugSwitch(process.argv.slice(1), (name) => app.commandLine.hasSwitch(name));
if (debugSwitch) {
  log(`refused to start with ${debugSwitch}`);
  if (!quiet) dialog.showErrorBox(TITLE, `FastCompute can't open with the switch ${debugSwitch}. Please start it from its normal shortcut.`);
  app.exit(check.TAMPER_EXIT);
  return;
}

// The files Chromium reads by itself (not through Node or fc://): the preloads and the GPU and relay windows.
const direct = Object.keys(manifest.files).filter((rel) => /^resources\/app\/app\/((gpu|relay)\/|main\/preload\.js$)/i.test(rel));
const directProblems = direct.map((rel) => guard.verifyFile(fileOf(rel))).filter((v) => !v.ok);
if (directProblems.length) {
  tampered(directProblems, 'start');
  return;
}

guard.installHook((problems) => tampered(problems, 'main'));

// For app/main/main.js (the engine and the local hub start through child.js) and app/main/protocol.js (every file a
// window gets is checked first).
globalThis.__fcGuard = Object.freeze({
  candidate: manifest.candidate,
  gpuPv: !!check.gpuPvBuild(manifest),
  childModule: path.join(__dirname, 'child.js'),
  childArgs: (entry, args = []) => ['--fc-entry', entry, ...args],
  exitCode: check.TAMPER_EXIT,
  verify(file, bytes) {
    const v = guard.verify(file, bytes);
    if (!v.ok) tampered([v], 'window');
    return v.ok;
  },
  childStopped(what) {
    tampered([{ rel: what, why: 'found a changed file (see the lines above)' }], what);
  },
  get stopping() {
    return stopping;
  },
});

app.whenReady().then(() => {
  running = true;
  const background = () => guard.checkAll()
    .then((problems) => {
      if (problems.length) tampered(problems, 'background check');
      else log(`background check: all ${Object.keys(manifest.files).length} files are fine`);
    })
    .catch((e) => log(`background check failed: ${e.message}`));
  setTimeout(background, BACKGROUND_FIRST_MS).unref();
  setInterval(background, BACKGROUND_EVERY_MS).unref();
});

require(path.join(guard.appDir, 'app', 'main', 'boot.js'));
