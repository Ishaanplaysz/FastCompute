// Dev helper. Keeps node_modules OUTSIDE OneDrive, in %LOCALAPPDATA%\FastCompute\dev:
// npm 12 refuses to install into a junction, and OneDrive should not sync hundreds of MB of dependencies.
//
//   node scripts/dev.mjs install             install or update dependencies
//   node scripts/dev.mjs start [args...]     launch the app (extra args go to Electron)
//   node scripts/dev.mjs hub [args...]       run the local test hub
//   node scripts/dev.mjs test [globs...]     run tests
//   node scripts/dev.mjs node <file> [args]  run a Node script with dependencies available
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEPS = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev');
const NODE_MODULES = path.join(DEPS, 'node_modules');

function ensureDeps() {
  fs.mkdirSync(DEPS, { recursive: true });
  const pkg = fs.readFileSync(path.join(ROOT, 'package.json'));
  const npmrc = fs.readFileSync(path.join(ROOT, '.npmrc'));
  const stamp = crypto.createHash('sha256').update(pkg).update(npmrc).digest('hex');
  const stampFile = path.join(DEPS, '.fc-stamp');
  const upToDate = fs.existsSync(NODE_MODULES) && fs.existsSync(stampFile) &&
    fs.readFileSync(stampFile, 'utf8') === stamp;
  if (upToDate) return;

  fs.writeFileSync(path.join(DEPS, 'package.json'), pkg);
  fs.writeFileSync(path.join(DEPS, '.npmrc'), npmrc);
  const repoLock = path.join(ROOT, 'package-lock.json');
  const depsLock = path.join(DEPS, 'package-lock.json');
  if (fs.existsSync(repoLock)) fs.copyFileSync(repoLock, depsLock);

  const r = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: DEPS, stdio: 'inherit', shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
  // npm 12 did not run Electron's approved postinstall here; run its own installer, which checks checksums.json.
  const electronDir = path.join(NODE_MODULES, 'electron');
  if (fs.existsSync(electronDir) && !fs.existsSync(path.join(electronDir, 'dist', 'electron.exe'))) {
    const e = spawnSync(process.execPath, ['install.js'], { cwd: electronDir, stdio: 'inherit' });
    if (e.status !== 0) process.exit(e.status ?? 1);
  }
  if (fs.existsSync(depsLock)) fs.copyFileSync(depsLock, repoLock);
  fs.writeFileSync(stampFile, stamp);
}

const env = { ...process.env, NODE_PATH: NODE_MODULES, FASTCOMPUTE_DEPS: NODE_MODULES };
delete env.ELECTRON_RUN_AS_NODE;

function run(cmd, args) {
  const child = spawn(cmd, args, { cwd: ROOT, env, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
}

const [command = 'start', ...rest] = process.argv.slice(2);
ensureDeps();
switch (command) {
  case 'install':
    break;
  case 'start':
    run(path.join(NODE_MODULES, 'electron', 'dist', 'electron.exe'), [ROOT, ...rest]);
    break;
  case 'hub':
    run(process.execPath, [path.join(ROOT, 'hub-local', 'server.js'), ...rest]);
    break;
  case 'test':
    run(process.execPath, ['--test', ...(rest.length ? rest : ['tests/**/*.test.js'])]);
    break;
  case 'node':
    run(process.execPath, rest);
    break;
  default:
    console.error(`unknown command: ${command}`);
    process.exit(2);
}
