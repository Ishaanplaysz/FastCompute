'use strict';
// FastCompute real update test: an installed version (like a new PC) updates itself to the next one through the in-app updater
// (signed latest.json from a local "GitHub", download, checks, the app closes, silent setup, setup opens the app again).
// Run: node scripts\dev.mjs node scripts\update-e2e.js <old setup.exe> <new setup.exe>
// (new setup for a test: node scripts\dev.mjs node scripts\build-installer.js --version 0.0.1.5 --out <folder>).
// Needs %LOCALAPPDATA%\FastCompute\release-keys\update-signing-private.pem. Takes about 10-25 minutes.
// Keeps the real install's Windows registration (uninstall entry + Start menu shortcut) and restores it at the end.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const ROOT = process.cwd();
const { startHub } = require(path.join(ROOT, 'hub-local', 'server.js'));
const [OLD_SETUP, NEW_SETUP] = process.argv.slice(2);
const OLD_VERSION = /V([\d.]+)\.exe$/.exec(OLD_SETUP)[1];
const NEW_VERSION = /V([\d.]+)\.exe$/.exec(NEW_SETUP)[1];
const BASE = path.join(process.env.TEMP, 'fc-update-test');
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

function appProcesses() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${APP}', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter(Boolean);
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
        const call = async (method, params = {}) => {
          const res = await fetch(`http://127.0.0.1:${c.port}/call`, {
            method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(30_000),
          });
          const j = await res.json();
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
  fs.rmSync(APP, { recursive: true, force: true });
  fs.rmSync(LAD, { recursive: true, force: true });
  fs.mkdirSync(path.join(LAD, 'FastCompute'), { recursive: true });

  // The real install's registration (the test copy has the same AppId).
  const hadKey = spawnSync('reg.exe', ['query', KEY], { stdio: 'ignore' }).status === 0;
  if (hadKey) spawnSync('reg.exe', ['export', KEY, REG_BACKUP, '/y'], { stdio: 'ignore' });
  const hadLnk = fs.existsSync(START_LNK);
  if (hadLnk) fs.copyFileSync(START_LNK, LNK_BACKUP);
  log(`kept the real install's registration aside (uninstall entry ${hadKey}, Start menu ${hadLnk})`);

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
  const sig = crypto.sign('sha256', manifest, fs.readFileSync(PRIVATE_KEY, 'utf8')).toString('base64');
  const rel = await releaseServer(manifest, sig, NEW_SETUP);
  const relUrl = `http://127.0.0.1:${rel.address().port}`;
  log(`test hub ${hub.url} says latest V${NEW_VERSION}; test GitHub ${relUrl}`);

  fs.writeFileSync(path.join(LAD, 'FastCompute', 'config.json'), JSON.stringify({
    hub: { mode: 'local', url: hub.url },
    updates: { baseUrl: relUrl, noticesUrl: `${relUrl}/notices.json` },
  }, null, 2));

  try {
    log(`installing ${path.basename(OLD_SETUP)} into ${APP}`);
    const inst = spawnSync(OLD_SETUP, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/MERGETASKS="!desktopicon"', `/DIR=${APP}`], { stdio: 'ignore' });
    check('old version installed', inst.status === 0 && fs.existsSync(path.join(APP, 'FastCompute.exe')), `exit ${inst.status}`);

    const env = { ...process.env, LOCALAPPDATA: LAD };
    for (const k of ['NODE_PATH', 'FASTCOMPUTE_DEPS', 'FASTCOMPUTE_HUB', 'ELECTRON_RUN_AS_NODE']) delete env[k];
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
    s = await waitFor('the new version', async () => {
      const st = await call('app.getState');
      return st.app && st.app.version === NEW_VERSION && st.user ? st : null;
    }, 120_000);
    check('the app opened again by itself as the new version', s.app.version === NEW_VERSION, `V${s.app.version}`);
    check('still signed in, same credits', s.user.name === 'updtest' && s.user.credits === creditsBefore,
      `${s.user.name}, ${s.user.credits} credits`);
    check("\"What's new\" is shown once", !!(s.whatsNew && String(s.whatsNew.version) === NEW_VERSION), JSON.stringify(s.whatsNew || null).slice(0, 80));
    check('no more update offered', !s.update || s.update.state === 'none', s.update ? s.update.state : '');
    const exe = path.join(APP, 'FastCompute.exe');
    const fileVersion = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Item '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim();
    log(`  program file version now: ${fileVersion}`);
  } catch (e) {
    check(`test stopped: ${e.message}`, false);
  } finally {
    for (const line of appProcesses()) {
      const pid = Number(line.split(' ')[0]);
      try {
        process.kill(pid);
      } catch {
        // gone
      }
    }
    await sleep(3000);
    const un = path.join(APP, 'unins000.exe');
    if (fs.existsSync(un)) spawnSync(un, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { stdio: 'ignore' });
    for (let i = 0; i < 60 && fs.existsSync(path.join(APP, 'FastCompute.exe')); i++) await sleep(1000);
    log(`test copy uninstalled: ${!fs.existsSync(path.join(APP, 'FastCompute.exe'))}`);
    if (hadKey) log(`real uninstall entry restored: ${spawnSync('reg.exe', ['import', REG_BACKUP], { stdio: 'ignore' }).status === 0}`);
    if (hadLnk && !fs.existsSync(START_LNK)) {
      fs.copyFileSync(LNK_BACKUP, START_LNK);
      log('real Start menu shortcut restored');
    }
    rel.close();
    await hub.close();
    const passed = results.filter((r) => r.ok).length;
    log(`RESULT: ${passed}/${results.length} checks passed`);
    process.exit(passed === results.length ? 0 : 1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
