'use strict';
// FastCompute real hotfix test, on the installed app (like a new PC):
//  1. a signed, critical hotfix 1 appears on a local stand-in for the version's GitHub release: the app downloads and
//     checks it, restarts by itself, the fix is in (a changed help text and an added file), the "Important notice" is
//     there once, and after running fine for 15 seconds the fix stays;
//  2. the same version is installed again over it (its setup puts its own files back): the app notices, gets hotfix 1
//     again and puts it in again;
//  3. a broken hotfix 2 (the engine can not start with it): the app restarts, the engine fails, FastCompute takes the fix
//     back out by itself and starts again on hotfix 1 (notice: taken back out). Hotfix 2 is never downloaded again.
// Run: node scripts\dev.mjs node scripts\hotfix-e2e.js <FastCompute-Setup-V<version>.exe> [--real <folder> | --tamper]
// --real <folder>: instead of 1-3, the real hotfix that make-hotfix.js made (its signed hotfix.json, the signature and
// the files, exactly as they go on the release): it goes in, every file matches, its notes show, and it stays.
// --tamper: instead of 1-3, the tamper lock (app/guard): the installed app refuses to open with a changed engine, main or
// window file, an extra program file, a changed app.asar or a debugging switch; NODE_OPTIONS code never runs; with
// everything put back it opens again and its background check is happy. (FASTCOMPUTE_TAMPER_TEST: no message box.)
// Needs %LOCALAPPDATA%\FastCompute\release-keys\update-signing-private.pem (the app only trusts hotfixes signed with it).
// Installs a test copy in %TEMP%\fc-hotfix-test with its own data folder (its setup and uninstaller get it too), keeps the
// real install's Windows registration (uninstall entry + Start menu shortcut) aside and restores it at the end (the
// shortcut right after every setup), and stops everything that runs from the test folder before it is uninstalled or
// deleted. Takes about 5-10 minutes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const ROOT = process.cwd();
const { startHub } = require(path.join(ROOT, 'hub-local', 'server.js'));
const SETUP = process.argv[2];
if (!SETUP || !fs.existsSync(SETUP)) throw new Error('usage: hotfix-e2e.js <FastCompute-Setup-V<version>.exe>');
const VERSION = /V([\d.]+)\.exe$/.exec(SETUP)[1];
const realArg = process.argv.indexOf('--real');
const REAL = realArg > 0 && process.argv[realArg + 1] ? path.resolve(process.argv[realArg + 1]) : null;
const TAMPER = process.argv.includes('--tamper');
// %TEMP% can be an 8.3 short path (C:\Users\LONGNA~1\...) while Windows names running programs by their long path
// (C:\Users\longname\...): the test folder is the long one, so the test copy's processes can be found.
const TMP = os.tmpdir();
const LONG_TMP = fs.realpathSync.native(TMP);
const BASE = path.join(LONG_TMP, 'fc-hotfix-test');
const APP = path.join(BASE, 'app');
const RES = path.join(APP, 'resources', 'app');
const LAD = path.join(BASE, 'lad');
const DATA = path.join(LAD, 'FastCompute');
const HOTFIX = path.join(DATA, 'hotfix');
const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{7B6C3E5A-2F1D-4B8E-9C3A-FA57C0A0E001}_is1';
const REG_BACKUP = path.join(process.env.TEMP, 'fc-hotfix-test-uninstall-key.reg');
const START_LNK = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'FastCompute.lnk');
const LNK_BACKUP = path.join(process.env.TEMP, 'fc-hotfix-test-startmenu.lnk');
const PRIVATE_KEY = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'release-keys', 'update-signing-private.pem');
// (No quotes around the task: Node would send them as \" and the setup would not know the task, so it put a FastCompute
// shortcut on the real Desktop pointing at this test copy; 16 Dec 2026.)
const INSTALL_ARGS = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/MERGETASKS=!desktopicon', `/DIR=${APP}`];

const t0 = Date.now();
const log = (m) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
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
  const stack = [path.join(DATA, 'profiles')];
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

// The app's control port (written by the engine at every start); after: only a start after that time.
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
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // keep waiting
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A stand-in for GitHub's release downloads (releases/download/V<version>/<name>); everything else is 404.
function releaseServer() {
  const files = new Map();
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push(u.pathname);
    const body = files.get(u.pathname);
    if (!body) {
      res.statusCode = 404;
      return res.end('Not Found');
    }
    res.writeHead(200, { 'content-length': body.length, 'content-type': 'application/octet-stream' });
    return res.end(body);
  });
  const key = require('./signing-key.js').loadSigningKey(PRIVATE_KEY);
  const publish = (number, contents, notes) => {
    const list = Object.entries(contents).map(([p, text], i) => {
      const buf = Buffer.from(text);
      const asset = `hf${number}-${i + 1}-${path.basename(p)}`;
      files.set(`/releases/download/V${VERSION}/${asset}`, buf);
      return { path: p, size: buf.length, sha256: sha(buf), asset };
    });
    const json = Buffer.from(JSON.stringify({ app: 'FastCompute', version: VERSION, number, critical: true, released: new Date().toISOString(), notes, files: list }, null, 2));
    files.set(`/releases/download/V${VERSION}/hotfix.json`, json);
    files.set(`/releases/download/V${VERSION}/hotfix.json.sig`, Buffer.from(crypto.sign('sha256', json, key).toString('base64')));
  };
  // --real: a folder made by make-hotfix.js, served as it is (its own signature, checked by the app's built-in key).
  const publishDir = (dir) => {
    const json = fs.readFileSync(path.join(dir, 'hotfix.json'));
    const hf = JSON.parse(json.toString('utf8'));
    if (hf.version !== VERSION) throw new Error(`${dir} is a hotfix for V${hf.version}, not V${VERSION}`);
    for (const f of hf.files) files.set(`/releases/download/V${VERSION}/${f.asset}`, fs.readFileSync(path.join(dir, f.asset)));
    files.set(`/releases/download/V${VERSION}/hotfix.json`, json);
    files.set(`/releases/download/V${VERSION}/hotfix.json.sig`, fs.readFileSync(path.join(dir, 'hotfix.json.sig')));
    return hf;
  };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, publish, publishDir, hits, url: `http://127.0.0.1:${server.address().port}` })));
}

const inApp = (p) => path.join(RES, ...p.split('/'));
const readApp = (p) => {
  try {
    return fs.readFileSync(inApp(p));
  } catch {
    return null;
  }
};
const appLog = () => {
  try {
    return fs.readFileSync(path.join(DATA, 'logs', 'default.log'), 'utf8');
  } catch {
    return '';
  }
};

// --real: the real hotfix on the installed copy (signed in as hftest, no hotfix yet).
async function realRun(rel) {
  const hf = rel.publishDir(REAL);
  const t1 = Date.now();
  log(`published the real hotfix ${hf.number}: ${hf.files.map((f) => f.path).join(', ')}; waiting for the app to get it and restart by itself`);
  const call = await control(t1, 4 * 60_000);
  let s = await waitFor(`hotfix ${hf.number} in the state (signed in again)`, async () => {
    const st = await call('app.getState');
    return st.app.hotfix === hf.number && st.user ? st : null;
  }, 60_000);
  check(`the app restarted by itself with the real hotfix ${hf.number} in`, s.app.hotfix === hf.number && s.user && s.user.name === 'hftest',
    `hotfix ${s.app.hotfix}, ${s.user && s.user.name}`);
  const wrong = hf.files.filter((f) => {
    const b = readApp(f.path);
    return !b || sha(b) !== f.sha256;
  }).map((f) => f.path);
  check('every file of the hotfix is in the installed app, byte for byte', wrong.length === 0, wrong.join(', '));
  check('"Important notice" with the hotfix\'s notes', s.hotfixNotice && s.hotfixNotice.kind === 'applied' && s.hotfixNotice.number === hf.number
    && s.hotfixNotice.notes === hf.notes, JSON.stringify(s.hotfixNotice));
  const kept = await waitFor(`hotfix ${hf.number} to stay (15 seconds of running fine)`, async () => {
    const st = readJson(path.join(HOTFIX, 'state.json'));
    return st && !st.trial && st.current && st.current.number === hf.number ? st : null;
  }, 3 * 60_000, 2000);
  check('after 15 seconds of running fine the hotfix stays (backup removed)', kept && !fs.existsSync(path.join(HOTFIX, 'backup', String(hf.number))));
  await call('hotfix.noticeSeen');
  s = await call('app.getState');
  check('still signed in with the hotfix; the notice is gone after OK', s.user && s.app.hotfix === hf.number && s.hotfixNotice === null);
  const text = appLog();
  check('the app log tells the story', text.includes(`hotfix ${hf.number}: put in`) && text.includes(`hotfix ${hf.number}: FastCompute runs fine with it`));
}

// --tamper: the tamper lock on the installed copy (running, signed in as hftest, no hotfix).
async function tamperRun(env) {
  const exe = path.join(APP, 'FastCompute.exe');
  const lockLog = () => {
    try {
      return fs.readFileSync(path.join(DATA, 'logs', 'tamper-lock.log'), 'utf8');
    } catch {
      return '';
    }
  };
  const fuses = require(path.join(ROOT, 'scripts', 'tamper-lock.js')).readFuses(exe);
  check('the installed app has the tamper lock (app.asar; asar check, NODE_OPTIONS and --inspect fuses; fc still works)',
    fs.existsSync(path.join(APP, 'resources', 'app.asar')) && fuses.EnableEmbeddedAsarIntegrityValidation && fuses.OnlyLoadAppFromAsar
    && !fuses.EnableNodeOptionsEnvironmentVariable && !fuses.EnableNodeCliInspectArguments && fuses.RunAsNode, JSON.stringify(fuses));
  await waitFor('the background check', () => /background check: all \d+ files are fine/.test(lockLog()), 6 * 60_000, 2000).catch(() => null);
  check('a clean install: the background check finds every file as shipped', /background check: all \d+ files are fine/.test(lockLog()),
    lockLog().split('\n').slice(-3).join(' | '));
  if ((await stopTestProcesses('before changing files')).length) throw new Error('the app did not close');

  // Starts the test copy and waits until it closes by itself (or waitMs). code null: still running.
  const runOnce = async ({ args = [], extraEnv = {}, waitMs = 90_000 } = {}) => {
    const before = lockLog().length;
    const t = Date.now();
    const p = spawn(exe, ['--hidden', ...args], { env: { ...env, FASTCOMPUTE_TAMPER_TEST: '1', ...extraEnv }, stdio: 'ignore' });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), waitMs);
      p.once('exit', (c) => {
        clearTimeout(timer);
        resolve(c);
      });
      p.once('error', () => {
        clearTimeout(timer);
        resolve('error');
      });
    });
    const lines = lockLog().slice(before);
    if (code === null) await stopTestProcesses('after a run that kept going');
    else await stopTestProcesses('after the run');
    return { code, lines, secs: Math.round((Date.now() - t) / 1000) };
  };
  const change = (rel, fn) => {
    const f = inApp(rel);
    const orig = fs.readFileSync(f);
    fs.writeFileSync(f, fn(orig));
    return () => fs.writeFileSync(f, orig);
  };
  const refused = (r, rel, why) => r.code === 86 && r.lines.includes(`${rel}: ${why}`);
  const say = (r) => `exit ${r.code} after ${r.secs} s; ${r.lines.trim().split('\n').pop() || 'no lock lines'}`;

  for (const [rel, what] of [['engine/version.js', 'an engine file'], ['app/main/protocol.js', 'a main-process file'],
    ['app/ui/js/app.js', 'a window file'], ['app/main/preload.js', 'the preload']]) {
    const undo = change(rel, (b) => Buffer.concat([b, Buffer.from('\n// changed by hand\n')]));
    const r = await runOnce();
    undo();
    check(`refuses to open with ${what} changed (${rel})`, refused(r, `resources/app/${rel}`, 'it was changed'), say(r));
  }

  const extra = inApp('engine/roles/cheat.js');
  fs.writeFileSync(extra, "module.exports = 'cheat';\n");
  const rExtra = await runOnce({ waitMs: 6 * 60_000 });
  fs.rmSync(extra, { force: true });
  check('an extra program file: the background check finds it and FastCompute closes', refused(rExtra, 'resources/app/engine/roles/cheat.js', 'it is not part of FastCompute'), say(rExtra));

  const asarFile = path.join(APP, 'resources', 'app.asar');
  const asarOrig = fs.readFileSync(asarFile);
  const at = asarOrig.indexOf(Buffer.from('tamper lock'));
  const bad = Buffer.from(asarOrig);
  bad[at] = bad[at] === 0x74 ? 0x54 : 0x74; // t <-> T inside guard.js's text
  fs.writeFileSync(asarFile, bad);
  const rAsar = await runOnce({ waitMs: 45_000 });
  fs.writeFileSync(asarFile, asarOrig);
  check('a changed app.asar: FastCompute.exe itself refuses to run it (no lock line, no app)', at > 0 && rAsar.code !== 0 && !rAsar.lines.trim(), say(rAsar));

  const rDebug = await runOnce({ args: ['--remote-debugging-port=9555'], waitMs: 45_000 });
  check('refuses to open with --remote-debugging-port', rDebug.code === 86 && /refused to start with --remote-debugging-port/.test(rDebug.lines), say(rDebug));
  // Chromium also reads "-x" and "/x" switches, in any case.
  for (const sw of ['-remote-debugging-port=9555', '/REMOTE-DEBUGGING-PORT=9555']) {
    const r = await runOnce({ args: [sw], waitMs: 45_000 });
    check(`refuses to open with ${sw}`, r.code === 86 && /refused to start with --remote-debugging-port/.test(r.lines), say(r));
  }

  const marker = path.join(BASE, 'node-options-ran.txt');
  const evil = path.join(BASE, 'evil.js');
  fs.writeFileSync(evil, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const t0 = Date.now();
  spawn(exe, ['--hidden'], { env: { ...env, NODE_OPTIONS: `--require "${evil}"` }, detached: true, stdio: 'ignore' }).unref();
  const call = await control(t0, 3 * 60_000);
  const s = await waitFor('sign-in', async () => {
    const st = await call('app.getState');
    return st.user ? st : null;
  }, 60_000);
  check('with every file put back FastCompute opens again (signed in); NODE_OPTIONS code never ran',
    s.user && s.user.name === 'hftest' && !fs.existsSync(marker), `${s.user && s.user.name}, marker ${fs.existsSync(marker)}`);
  const logAt = lockLog().length;
  await waitFor('the background check again', () => /background check: all \d+ files are fine/.test(lockLog().slice(logAt)), 6 * 60_000, 2000).catch(() => null);
  check('...and its background check is happy again', /background check: all \d+ files are fine/.test(lockLog().slice(logAt)), lockLog().slice(logAt).trim().split('\n').pop());

  const fc = spawnSync(exe, [inApp('bin/fc.js'), 'help'], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000 });
  check('the fc command (FastCompute.exe as Node) still works', fc.status === 0 && /fc/i.test(fc.stdout), `exit ${fc.status}: ${(fc.stdout || fc.stderr || '').trim().split('\n')[0]}`);
}

async function main() {
  if ((await stopTestProcesses('left from an earlier run')).length) throw new Error(`a test copy still runs from ${BASE}`);
  fs.rmSync(BASE, { recursive: true, force: true });
  // Hotfixes run on returning profiles; the first-run picker has its own smoke test.
  fs.mkdirSync(path.join(DATA, 'profiles', 'default'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'profiles', 'default', 'settings.json'), '{}');

  const hadKey = spawnSync('reg.exe', ['query', KEY], { stdio: 'ignore' }).status === 0;
  if (hadKey) spawnSync('reg.exe', ['export', KEY, REG_BACKUP, '/y'], { stdio: 'ignore' });
  const hadLnk = fs.existsSync(START_LNK);
  if (hadLnk) fs.copyFileSync(START_LNK, LNK_BACKUP);
  log(`kept the real install's registration aside (uninstall entry ${hadKey}, Start menu ${hadLnk})`);
  // Each test setup points the Start menu's FastCompute at the test copy (same AppId); put the real one back at once, or
  // FastCompute opened from Start during the test is the test copy on the real data folder.
  const realShortcutBack = () => {
    try {
      if (hadLnk) fs.copyFileSync(LNK_BACKUP, START_LNK);
      else fs.rmSync(START_LNK, { force: true });
    } catch (e) {
      log(`could not put the real Start menu shortcut back yet: ${e.message}`);
    }
  };

  const hub = await startHub({ port: 0 });
  const rel = await releaseServer();
  log(`test hub ${hub.url}; test GitHub ${rel.url}`);
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
    hub: { mode: 'local', url: hub.url },
    updates: { baseUrl: rel.url, noticesUrl: `${rel.url}/notices.json` },
    hotfix: { baseUrl: rel.url, firstMs: 3000, everyMs: 8000, pollMs: 1000, maxWaitMs: 120000, restartDelayMs: 1500 },
  }, null, 2));
  // Everything that can start the test copy (this test, its setup, its uninstaller) gets this: the test copy's own data
  // folder, never the real one.
  const env = { ...process.env, LOCALAPPDATA: LAD, FASTCOMPUTE_PREPARE_IMAGES: '0' };
  for (const k of ['NODE_PATH', 'FASTCOMPUTE_DEPS', 'FASTCOMPUTE_HUB', 'ELECTRON_RUN_AS_NODE', 'FASTCOMPUTE_IMAGES', 'FASTCOMPUTE_VENDOR']) delete env[k];

  try {
    log(`installing ${path.basename(SETUP)} into ${APP}`);
    const inst = spawnSync(SETUP, INSTALL_ARGS, { env, stdio: 'ignore' });
    realShortcutBack();
    const pkg = readJson(inApp('package.json')) || {};
    check('installed; the app starts through app/main/boot.js', inst.status === 0 && pkg.main === 'app/main/boot.js' && fs.existsSync(inApp('app/main/hotfix-boot.js')),
      `exit ${inst.status}, main ${pkg.main}`);

    spawn(path.join(APP, 'FastCompute.exe'), ['--hidden'], { env, detached: true, stdio: 'ignore' }).unref();
    let call = await control(0);
    const legal = await call('legal.get');
    await call('auth.signInDev', { name: 'hftest', acceptTerms: { version: legal.termsVersion, ageGroup: 'adult' } });
    let s = await waitFor('sign-in', async () => {
      const st = await call('app.getState');
      return st.user ? st : null;
    }, 60_000);
    check('the installed app runs, no hotfix yet', s.app.version === VERSION && s.app.hotfix === null && s.hotfixNotice === null,
      `V${s.app.version}, hotfix ${s.app.hotfix}, notice ${JSON.stringify(s.hotfixNotice)}`);

    if (REAL) await realRun(rel);
    else if (TAMPER) await tamperRun(env);
    else {
      // ---- 1. a good hotfix
      const help0 = readApp('support/help.txt').toString('utf8');
      const help1 = `${help0.trimEnd()}\n\nQ: HOTFIX-E2E question\nA: HOTFIX-E2E-1 answer\n`;
      const marker1 = "'use strict';\nmodule.exports = 'hotfix e2e 1';\n";
      const notes1 = 'Fixed: a test problem (hotfix e2e 1).\nThis line is the second line of the notes.';
      const t1 = Date.now();
      rel.publish(1, { 'support/help.txt': help1, 'engine/hotfix-e2e-marker.js': marker1 }, notes1);
      log('published hotfix 1; waiting for the app to get it and restart by itself');
      call = await control(t1, 4 * 60_000);
      s = await waitFor('hotfix 1 in the state (signed in again)', async () => {
        const st = await call('app.getState');
        return st.app.hotfix === 1 && st.user ? st : null;
      }, 60_000);
      check('the app restarted by itself with hotfix 1 in', s.app.hotfix === 1 && s.user && s.user.name === 'hftest', `hotfix ${s.app.hotfix}, ${s.user && s.user.name}`);
      const help = await call('support.help');
      check('the fixed file is in use (help text)', help.faq.some((q) => q.a === 'HOTFIX-E2E-1 answer'));
      check('the added file is there', String(readApp('engine/hotfix-e2e-marker.js')) === marker1);
      check('"Important notice" with what was fixed', s.hotfixNotice && s.hotfixNotice.kind === 'applied' && s.hotfixNotice.number === 1 && s.hotfixNotice.notes === notes1,
        JSON.stringify(s.hotfixNotice));
      const st1 = readJson(path.join(HOTFIX, 'state.json'));
      check('hotfix 1 is on trial first, with a backup', st1 && st1.trial && st1.trial.number === 1 && fs.existsSync(path.join(HOTFIX, 'backup', '1', 'list.json')),
        JSON.stringify(st1 && st1.trial));
      const kept = await waitFor('hotfix 1 to stay (15 seconds of running fine)', async () => {
        const st = readJson(path.join(HOTFIX, 'state.json'));
        return st && !st.trial && st.current && st.current.number === 1 ? st : null;
      }, 3 * 60_000, 2000);
      check('after 15 seconds of running fine hotfix 1 stays (backup removed)', kept && !fs.existsSync(path.join(HOTFIX, 'backup', '1')));
      await call('hotfix.noticeSeen');
      s = await call('app.getState');
      check('the notice is gone after OK', s.hotfixNotice === null);

      // ---- 2. the same version installed again: its setup puts its own files back
      if ((await stopTestProcesses('before installing the same version again')).length) throw new Error('the app did not close');
      log('installing the same setup again over it');
      const re = spawnSync(SETUP, INSTALL_ARGS, { env, stdio: 'ignore' });
      realShortcutBack();
      check('the same version installed again: its own files are back', re.status === 0
        && String(readApp('support/help.txt')) === help0 && readApp('engine/hotfix-e2e-marker.js') === null, `exit ${re.status}`);
      const t3 = Date.now();
      const stateFile = path.join(HOTFIX, 'state.json');
      spawn(path.join(APP, 'FastCompute.exe'), ['--hidden'], { env, detached: true, stdio: 'ignore' }).unref();
      const st3 = await waitFor('hotfix 1 to go in again', () => {
        const st = readJson(stateFile);
        return st && st.trial && st.trial.number === 1 && st.trial.copied && fs.statSync(stateFile).mtimeMs > t3 ? st : null;
      }, 4 * 60_000);
      check('the app noticed, got hotfix 1 again and put it in again (fresh, not on top of the lost one)',
        st3.trial.prev === null && st3.current.number === 1, JSON.stringify({ trial: st3.trial, event: st3.event && st3.event.kind }));
      call = await control(fs.statSync(stateFile).mtimeMs, 2 * 60_000);
      s = await waitFor('hotfix 1 in the state again', async () => {
        const st = await call('app.getState');
        return st.app.hotfix === 1 ? st : null;
      }, 60_000);
      const helpAgain = await call('support.help');
      check('hotfix 1 works again (help text and the added file)', helpAgain.faq.some((q) => q.a === 'HOTFIX-E2E-1 answer')
        && String(readApp('engine/hotfix-e2e-marker.js')) === marker1);
      check('the app log says why', /hotfix 1: its files are not in FastCompute any more/.test(appLog()));
      await waitFor('hotfix 1 to stay again', () => {
        const st = readJson(stateFile);
        return st && !st.trial && st.current && st.current.number === 1 ? st : null;
      }, 3 * 60_000, 2000);
      await call('hotfix.noticeSeen');

      // ---- 3. a broken hotfix: the engine can not start with it
      const versionJs = readApp('engine/version.js');
      const t2 = Date.now();
      rel.publish(2, {
        'support/help.txt': `${help1}\nQ: HOTFIX-E2E two\nA: HOTFIX-E2E-2 answer\n`,
        'engine/version.js': "'use strict';\nthrow new Error('hotfix e2e: broken on purpose');\n",
        'engine/hotfix-e2e-marker2.js': "module.exports = 'hotfix e2e 2';\n",
      }, 'Broken on purpose (hotfix e2e 2).');
      log('published broken hotfix 2; waiting for: restart, engine fails, taken back out, start again');
      call = await control(t2, 6 * 60_000);
      // The notice is in the state at once; the saved account signs in again a moment later.
      s = await waitFor('the app back on hotfix 1 (signed in again)', async () => {
        const st = await call('app.getState');
        return st.hotfixNotice && st.hotfixNotice.kind === 'rolled-back' && st.user ? st : null;
      }, 60_000);
      check('hotfix 2 was taken back out by itself; the app runs on hotfix 1 again', s.app.hotfix === 1 && s.user && s.user.name === 'hftest', `hotfix ${s.app.hotfix}, ${s.user && s.user.name}`);
      check('"Important notice": taken back out', s.hotfixNotice && s.hotfixNotice.number === 2, JSON.stringify(s.hotfixNotice));
      const v = readApp('engine/version.js');
      check('the broken file is back as it was', v && sha(v) === sha(versionJs));
      check('the file hotfix 2 added is gone', readApp('engine/hotfix-e2e-marker2.js') === null);
      const help2 = await call('support.help');
      check('hotfix 1 is still in, hotfix 2 is not', help2.faq.some((q) => q.a === 'HOTFIX-E2E-1 answer') && !help2.faq.some((q) => q.a === 'HOTFIX-E2E-2 answer'));
      const st2 = readJson(path.join(HOTFIX, 'state.json'));
      check('hotfix 2 is marked as failed', st2 && Array.isArray(st2.failed) && st2.failed.includes(2) && st2.current && st2.current.number === 1, JSON.stringify(st2 && { failed: st2.failed, reason: st2.event && st2.event.reason }));
      const ctl = findControl();
      const before = ctl ? fs.statSync(ctl).mtimeMs : 0;
      await sleep(25_000); // three more checks
      check('hotfix 2 is not downloaded or put in again', !fs.existsSync(path.join(HOTFIX, 'staged', '2')) && fs.statSync(findControl()).mtimeMs === before);
      const text = appLog();
      check('the app log tells the story', /hotfix 1: put in/.test(text) && /hotfix 1: FastCompute runs fine with it/.test(text) && /hotfix 2: taken back out/.test(text),
        (text.match(/hotfix 2: taken back out[^\n]*/) || [''])[0].slice(0, 160));
    }
  } catch (e) {
    check(`test stopped: ${e.message}`, false);
    const text = appLog();
    if (text) console.log(text.split('\n').filter((l) => /hotfix|engine (exited|started|failed)|FastCompute starting/.test(l)).slice(-30).join('\n'));
  } finally {
    // Nothing may run from the test folder while it is uninstalled or deleted: a copy still running there breaks.
    const running = await stopTestProcesses('before uninstalling the test copy');
    const un = path.join(APP, 'unins000.exe');
    if (!running.length && fs.existsSync(un)) spawnSync(un, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { env, stdio: 'ignore' });
    for (let i = 0; i < 60 && !running.length && fs.existsSync(path.join(APP, 'FastCompute.exe')); i++) await sleep(1000);
    log(`test copy uninstalled: ${!fs.existsSync(path.join(APP, 'FastCompute.exe'))}`);
    if (hadKey) spawnSync('reg.exe', ['import', REG_BACKUP], { stdio: 'ignore' });
    if (hadLnk && !fs.existsSync(START_LNK)) fs.copyFileSync(LNK_BACKUP, START_LNK);
    const keyBack = spawnSync('reg.exe', ['query', KEY], { stdio: 'ignore' }).status === 0;
    log(`real install's registration restored: uninstall entry ${keyBack === hadKey}, Start menu ${fs.existsSync(START_LNK) === hadLnk}`);
    fs.rmSync(REG_BACKUP, { force: true });
    fs.rmSync(LNK_BACKUP, { force: true });
    rel.server.close();
    await hub.close?.();
    const left = await stopTestProcesses('before deleting the test folder');
    if (left.length) check('nothing runs from the test folder when it is deleted', false, `${BASE} is kept`);
    else fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} passed${failed.length ? `; FAILED: ${failed.map((r) => r.name).join('; ')}` : ' - ALL GOOD'}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
