'use strict';
// Starts the engine or the local test hub (Electron utility processes) behind the same tamper lock as the main process
// (see check.js): app/main/main.js forks this file with --fc-entry <the real start file> [its own arguments].
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const check = require('./check');
const manifest = require('./manifest.json');

const at = process.argv.indexOf('--fc-entry');
const entry = at > 0 ? process.argv[at + 1] : null;
const DATA_ROOT = path.join(process.env.LOCALAPPDATA || '', 'FastCompute');
const LOG_FILE = path.join(DATA_ROOT, 'logs', 'tamper-lock.log');
const who = entry ? path.basename(path.dirname(entry)) : '?';
function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${who}] ${line}\n`);
  } catch {
    // no log: still check
  }
}

const guard = check.createGuard({ installDir: path.dirname(process.execPath), manifest, dataDir: path.join(DATA_ROOT, 'hotfix'), log });
if (!entry || !guard.inside(entry, guard.appDir)) {
  log(`refused to start ${entry}`);
  process.exit(check.TAMPER_EXIT);
}
guard.installHook((problems) => {
  log(`stopped: ${check.describe(problems)}`);
  process.exit(check.TAMPER_EXIT);
});
// The start file sees the same arguments as when it is started by itself: [exe, entry, ...its own arguments].
process.argv = [process.argv[0], entry, ...process.argv.slice(at + 2)];
Module._load(entry, null, true);
