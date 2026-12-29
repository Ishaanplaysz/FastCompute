'use strict';
// FastCompute real update test: an installed version (like a new PC) updates itself to the next one through the in-app updater
// (signed latest.json from a local "GitHub", download, checks, the app closes, silent setup, setup opens the app again).
// Run: node scripts\dev.mjs node scripts\update-e2e.js <old setup.exe> <new setup.exe>
// (new setup for a test: node scripts\dev.mjs node scripts\build-installer.js --version 0.0.1.5 --out <folder>).
// Needs %LOCALAPPDATA%\FastCompute\release-keys\update-signing-private.pem. Takes about 10-25 minutes.
// Keeps the real install's Windows registration (uninstall entry + Start menu shortcut) and restores it at the end (the
// shortcut right after every setup). The test copy's setup and uninstaller get its own data folder too, and everything
// that runs from the test folder is stopped before the test copy is uninstalled or its folders are deleted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const ROOT = process.cwd();
const { startHub } = require(path.join(ROOT, 'hub-local', 'server.js'));
const [OLD_SETUP, NEW_SETUP] = process.argv.slice(2);
const OLD_VERSION = /V([\d.]+)\.exe$/.exec(OLD_SETUP)[1];
const NEW_VERSION = /V([\d.]+)\.exe$/.exec(NEW_SETUP)[1];
// %TEMP% can be an 8.3 short path (C:\Users\LONGNA~1\...) while Windows names running programs by their long path
// (C:\Users\longname\...): the test folder is the long one, so the test copy's processes can be found.
const TMP = os.tmpdir();
const LONG_TMP = fs.realpathSync.native(TMP);
const BASE = path.join(LONG_TMP, 'fc-update-test');
const APP = path.join(BASE, 'app');
const LAD = path.join(BASE, 'lad');
const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{7B6C3E5A-2F1D-4B8E-9C3A-FA57C0A0E001}_is1';
const REG_BACKUP = path.join(BASE, 'uninstall-key.reg');
const START_LNK = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'FastCompute.lnk');
const LNK_BACKUP = path.join(BASE, 'startmenu.lnk');
const PRIVATE_KEY = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'release-keys', 'update-signing-private.pem');

const t0 = Date.now();
const log = (m) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};

// A program path in its long form (a process started through the short %TEMP% path, as older runs did, is named by it).
const longForm = (p) => (p.toLowerCase().startsWith(`${TMP.toLowerCase()}${path.sep}`) ? LONG_TMP + p.slice(TMP.length) : p);
// Is file inside dir (a long path: BASE or a folder in it)? Not case-sensitive, like Windows.
const inside = (file, dir) => longForm(path.resolve(file)).toLowerCase().startsWith(`${path.resolve(dir).toLowerCase()}${path.sep}`);

// The running processes whose program is inside dir (the whole test folder by default), as { pid, exe, helper }
// (helper: an Electron helper process, started with --type=...).
function testProcesses(dir = BASE) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ForEach-Object { "$($_.ProcessId) $([int]($_.CommandLine -match '--type=')) $($_.ExecutablePath)" }`],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return out.split(/\r?\n/).map((l) => /^(\d+) ([01]) (.+)$/.exec(l.trim())).filter(Boolean)
    .map(([, pid, helper, exe]) => ({ pid: Number(pid), helper: helper === '1', exe })).filter((p) => inside(p.exe, dir));
}

// Stops everything that runs from the test folder (the test copy and its helpers, a copy opened some other way, a setup):
// taskkill per PID with its child processes, never by name (the real FastCompute keeps running), until none is left or
// 15 seconds have passed. Returns the ones still running: the folder may only be uninstalled or deleted when none is.
async function stopTestProcesses(why) {
  const end = Date.now() + 15_000;
  const tried = new Set();
  let list;
  try {
    list = testProcesses();
    while (list.length && Date.now() < end) {
      for (const p of list) {
        tried.add(p.pid);
        spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      }
      await sleep(500);
      list = testProcesses();
    }
  } catch (e) {
    // Not known what runs there, so count it as running: nothing is uninstalled or deleted.
    list = [{ pid: 0, exe: `(the process list failed: ${String(e.message).split('\n')[0]})` }];
  }
  const stopped = [...tried].filter((pid) => !list.some((p) => p.pid === pid));
  const parts = [];
  if (stopped.length) parts.push(`stopped ${stopped.join(', ')}`);
  if (list.length) parts.push(`STILL RUNNING: ${list.map((p) => `${p.pid} ${p.exe}`).join(', ')}`);
  log(`test copy processes ${why}: ${parts.join('; ') || 'none running'}`);
  return list;
}

function findControl() {
  const stack = [LAD];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === 'control.json') return p;
    }
  }
  return null;
}

async function control(after = 0, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const f = findControl();
    if (f && fs.statSync(f).mtimeMs > after) {
      try {
        const c = JSON.parse(fs.readFileSync(f, 'utf8'));
        // A named pipe (current apps) or a 127.0.0.1 port (older apps).
        const post = (body) => new Promise((resolve, reject) => {
          const data = Buffer.from(JSON.stringify(body));
          const req = http.request({
            ...(c.pipe ? { socketPath: c.pipe } : { host: '127.0.0.1', port: c.port }),
            path: '/call', method: 'POST', timeout: 30_000,
            headers: {
              host: c.pipe ? 'localhost' : `127.0.0.1:${c.port}`, authorization: `Bearer ${c.token}`,
              'content-type': 'application/json', 'content-length': data.length,
            },
          }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (x) => { text += x; });
            res.on('end', () => {
              try {
                resolve(JSON.parse(text));
              } catch {
                reject(new Error(`the app said ${res.statusCode}`));
              }
            });
          });
          req.on('timeout', () => req.destroy(new Error('the app did not answer in 30 seconds')));
          req.on('error', reject);
          req.end(data);
        });
        const call = async (method, params = {}) => {
          const j = await post({ method, params });
          if (j.error) throw new Error(typeof j.error === 'string' ? j.error : JSON.stringify(j.error));
          return j.result;
        };
        await call('app.getState');
        return call;
      } catch {
        // not answering yet
      }
    }
    await sleep(1000);
  }
  throw new Error('the app did not answer on its control port');
}

async function waitFor(what, fn, timeoutMs, everyMs = 1000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      // keep waiting
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function releaseServer(manifestBytes, sigText, file) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    log(`  release server: GET ${u.pathname}`);
    if (u.pathname === '/releases/latest/download/latest.json') return res.end(manifestBytes);
    if (u.pathname === '/releases/latest/download/latest.json.sig') return res.end(sigText);
    if (u.pathname === `/releases/download/V${NEW_VERSION}/${path.basename(file)}`) {
      res.writeHead(200, { 'content-length': fs.statSync(file).size, 'content-type': 'application/octet-stream' });
      return fs.createReadStream(file).pipe(res);
    }
    if (u.pathname === '/notices.json') return res.end('{"notices":[]}');
    res.statusCode = 404;
    return res.end('not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  if ((await stopTestProcesses('left from an earlier run')).length) throw new Error(`a test copy still runs from ${BASE}`);
  fs.rmSync(APP, { recursive: true, force: true });
  fs.rmSync(LAD, { recursive: true, force: true });
  // Model an existing user upgrading, not a new install waiting at the folder picker.
  const profile = path.join(LAD, 'FastCompute', 'profiles', 'default');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'settings.json'), '{}');

  // The real install's registration (the test copy has the same AppId).
  const hadKey = spawnSync('reg.exe', ['query', KEY], { stdio: 'ignore' }).status === 0;
  if (hadKey) spawnSync('reg.exe', ['export', KEY, REG_BACKUP, '/y'], { stdio: 'ignore' });
  const hadLnk = fs.existsSync(START_LNK);
  if (hadLnk) fs.copyFileSync(START_LNK, LNK_BACKUP);
  log(`kept the real install's registration aside (uninstall entry ${hadKey}, Start menu ${hadLnk})`);
  // Each test setup points the Start menu's FastCompute at the test copy (same AppId); put the real one back at once, or
  // FastCompute opened from Start during the test is the test copy on the real data folder. (The uninstall entry must
  // stay: the in-app update's setup finds the folder to update through it.)
  const realShortcutBack = () => {
    try {
      if (hadLnk) fs.copyFileSync(LNK_BACKUP, START_LNK);
      else fs.rmSync(START_LNK, { force: true });
    } catch (e) {
      log(`could not put the real Start menu shortcut back yet: ${e.message}`);
    }
  };

  const hub = await startHub({ port: 0 });
  await hub.db.query(`update hub_meta set latest_app = $1`, [NEW_VERSION]);
  const setupBytes = fs.statSync(NEW_SETUP).size;
  const sha256 = await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(NEW_SETUP).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  const manifest = Buffer.from(JSON.stringify({
    app: 'FastCompute', version: NEW_VERSION, tag: `V${NEW_VERSION}`, released: new Date().toISOString(), minSupported: OLD_VERSION,
    notes: `FastCompute V${NEW_VERSION}\n\nWhat is new:\n\n- This is a test update.`,
    windows: { file: path.basename(NEW_SETUP), size: setupBytes, sha256 },
  }, null, 2));
  const sig = crypto.sign('sha256', manifest, require('./signing-key.js').loadSigningKey(PRIVATE_KEY)).toString('base64');
  const rel = await releaseServer(manifest, sig, NEW_SETUP);
  const relUrl = `http://127.0.0.1:${rel.address().port}`;
  log(`test hub ${hub.url} says latest V${NEW_VERSION}; test GitHub ${relUrl}`);

  fs.writeFileSync(path.join(LAD, 'FastCompute', 'config.json'), JSON.stringify({
    hub: { mode: 'local', url: hub.url },
    updates: { baseUrl: relUrl, noticesUrl: `${relUrl}/notices.json` },
  }, null, 2));
  // Everything that can start the test copy (this test, its setup, its uninstaller; the in-app update passes on the app's
  // own) gets this: the test copy's own data folder, never the real one.
  const env = { ...process.env, LOCALAPPDATA: LAD };
  for (const k of ['NODE_PATH', 'FASTCOMPUTE_DEPS', 'FASTCOMPUTE_HUB', 'ELECTRON_RUN_AS_NODE']) delete env[k];

  try {
    log(`installing ${path.basename(OLD_SETUP)} into ${APP}`);
    // (no quotes around the task: see hotfix-e2e.js INSTALL_ARGS)
    const inst = spawnSync(OLD_SETUP, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/MERGETASKS=!desktopicon', `/DIR=${APP}`], { env, stdio: 'ignore' });
    realShortcutBack();
    check('old version installed', inst.status === 0 && fs.existsSync(path.join(APP, 'FastCompute.exe')), `exit ${inst.status}`);

    spawn(path.join(APP, 'FastCompute.exe'), ['--hidden'], { env, detached: true, stdio: 'ignore' }).unref();
    let call = await control(0);
    const legal = await call('legal.get');
    await call('auth.signInDev', { name: 'updtest', acceptTerms: { version: legal.termsVersion, ageGroup: 'adult' } });
    let s = await waitFor('sign-in', async () => {
      const st = await call('app.getState');
      return st.user ? st : null;
    }, 60_000);
    check('old version runs and signs in', s.app.version === OLD_VERSION && s.user.name === 'updtest',
      `V${s.app.version}, ${s.user.name}, ${s.user.credits} credits`);
    const creditsBefore = s.user.credits;

    await call('update.check');
    s = await waitFor('the update offer', async () => {
      const st = await call('app.getState');
      return st.update && st.update.state === 'available' ? st : null;
    }, 90_000);
    check('the update is offered', s.update.version === NEW_VERSION, `V${s.update.version}, ${s.update.sizeMb} MB`);

    const installAsked = Date.now();
    call('update.install', { when: 'now' }).catch(() => {});
    let sawDownload = false;
    await waitFor('the app to close for the update', async () => {
      try {
        const st = await call('app.getState');
        if (st.update && ['downloading', 'ready', 'installing'].includes(st.update.state)) sawDownload = true;
        if (st.update && st.update.state === 'error') throw new Error(`update error: ${st.update.message}`);
        return false;
      } catch (e) {
        if (/update error/.test(e.message)) throw e;
        return true; // the app stopped answering: it closed for the installer
      }
    }, 10 * 60_000, 500);
    check('downloaded, checked and handed to setup; the app closed', sawDownload,
      `pending.json ${fs.existsSync(path.join(LAD, 'FastCompute', 'updates', 'pending.json'))}`);

    log('waiting for setup to finish and open FastCompute again (can take several minutes on a busy PC)');
    call = await control(installAsked, 20 * 60_000);
    realShortcutBack();
    s = await waitFor('the new version', async () => {
      const st = await call('app.getState');
      return st.app && st.app.version === NEW_VERSION && st.user ? st : null;
    }, 120_000);
    check('the app opened again by itself as the new version', s.app.version === NEW_VERSION, `V${s.app.version}`);
    check('still signed in, same credits', s.user.name === 'updtest' && s.user.credits === creditsBefore,
      `${s.user.name}, ${s.user.credits} credits`);
    check("\"What's new\" is shown once", !!(s.whatsNew && String(s.whatsNew.version) === NEW_VERSION), JSON.stringify(s.whatsNew || null).slice(0, 80));
    check('no more update offered', !s.update || s.update.state === 'none', s.update ? s.update.state : '');
    // V0.0.2.1+: the tamper lock checks every file after the update too (an old file left behind would stop the app).
    if (fs.existsSync(path.join(APP, 'resources', 'app.asar'))) {
      const lockLog = () => {
        try {
          return fs.readFileSync(path.join(LAD, 'FastCompute', 'logs', 'tamper-lock.log'), 'utf8');
        } catch {
          return '';
        }
      };
      await waitFor('the tamper lock\'s background check', () => /background check: all \d+ files are fine|stopped \(/.test(lockLog()), 8 * 60_000, 2000).catch(() => null);
      const text = lockLog();
      check('the tamper lock is happy with the updated app (every file as shipped, nothing left over)',
        /background check: all \d+ files are fine/.test(text) && !/stopped \(/.test(text), text.trim().split('\n').slice(-2).join(' | ').slice(0, 300));
    }
    const exe = path.join(APP, 'FastCompute.exe');
    const fileVersion = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Item '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim();
    log(`  program file version now: ${fileVersion}`);
  } catch (e) {
    check(`test stopped: ${e.message}`, false);
  } finally {
    // Nothing may run from the test folder while it is uninstalled: a copy still running there breaks.
    const running = await stopTestProcesses('before uninstalling the test copy');
    const un = path.join(APP, 'unins000.exe');
    if (!running.length && fs.existsSync(un)) spawnSync(un, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { env, stdio: 'ignore' });
    for (let i = 0; i < 60 && !running.length && fs.existsSync(path.join(APP, 'FastCompute.exe')); i++) await sleep(1000);
    log(`test copy uninstalled: ${!fs.existsSync(path.join(APP, 'FastCompute.exe'))}`);
    if (hadKey) log(`real uninstall entry restored: ${spawnSync('reg.exe', ['import', REG_BACKUP], { stdio: 'ignore' }).status === 0}`);
    if (hadLnk && !fs.existsSync(START_LNK)) {
      fs.copyFileSync(LNK_BACKUP, START_LNK);
      log('real Start menu shortcut restored');
    }
    rel.close();
    await hub.close();
    if ((await stopTestProcesses('at the end')).length) check('nothing runs from the test folder at the end', false);
    const passed = results.filter((r) => r.ok).length;
    log(`RESULT: ${passed}/${results.length} checks passed`);
    process.exit(passed === results.length ? 0 : 1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
