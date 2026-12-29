'use strict';
// The app's first file (package.json "main"). Before anything else is loaded it puts a downloaded hotfix in place, or
// takes a bad one back out (app/main/hotfix-boot.js), then starts app/main/main.js. A hotfix never changes this file.
const path = require('node:path');
const { app } = require('electron');
const hotfixBoot = require('./hotfix-boot');

const ROOT = path.join(__dirname, '..', '..');
// The same profile and data folder as main.js: the one-copy-only lock belongs to them, and only the copy that holds the
// lock may change the app's files.
const profileArg = process.argv.find((a) => a.startsWith('--profile='));
const PROFILE = (profileArg ? profileArg.slice('--profile='.length) : 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'default';
const DATA_ROOT = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'FastCompute');
app.setPath('userData', path.join(DATA_ROOT, 'electron', PROFILE));

let version = '0';
try {
  version = String(require(path.join(ROOT, 'package.json')).version);
} catch {
  // no version: hotfixes stay off
}
// Only the installed app takes hotfixes (a developer's copy never changes its own code).
const hotfix = hotfixBoot.init({ appDir: ROOT, dataDir: path.join(DATA_ROOT, 'hotfix'), appVersion: version,
  enabled: app.isPackaged && !globalThis.__fcGuard?.candidate && version !== '0' });
if (app.requestSingleInstanceLock()) hotfix.atStart(); // (without the lock main.js quits at once: FastCompute is already open)

try {
  require('./main');
} catch (err) {
  // A changed file (the tamper lock, app/guard/guard.js) already said so and closes FastCompute: not a hotfix problem.
  if (err && err.code === 'FASTCOMPUTE_TAMPERED') return;
  // A hotfix on trial that breaks the start itself: take it back out and start again.
  if (!hotfix.status().trial) throw err;
  hotfix.rollback(`FastCompute could not start: ${err && err.message}`);
  app.relaunch();
  app.exit(0);
}
