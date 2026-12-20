'use strict';
// Hotfixes: an important fix for the SAME version, only the changed files.
// - engine/hotfix.js: the signed list of files is checked (only a few app folders), the files are downloaded and checked,
//   and FastCompute restarts when nobody is using this PC (at most 1 hour);
// - app/main/hotfix-boot.js: at that start the files go in (with a backup), stay when FastCompute runs fine, and come back
//   out by themselves when it does not.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { defaultRoot } = require('../engine/profile');
const { parseHotfix, safeHotfixPath, HotfixUpdater } = require('../engine/hotfix');
const { createHotfixBoot, MAX_BOOTS } = require('../app/main/hotfix-boot');
const { readSignedHotfixes } = require('../app/guard/check');

const HASH = 'a'.repeat(64);
const file = (over = {}) => ({ path: 'engine/vm/guest-ubuntu/provision.sh', size: 12000, sha256: HASH, asset: 'hotfix-1-1.bin', ...over });
const manifest = (over = {}) => ({ version: '0.0.1.9', number: 1, critical: true, notes: 'Ubuntu setup tries again.', files: [file()], ...over });

test('a hotfix for this version with a plain file list is accepted', () => {
  assert.deepEqual(parseHotfix(manifest(), 'V0.0.1.9'), {
    version: '0.0.1.9', number: 1, critical: true, notes: 'Ubuntu setup tries again.', files: [file()],
  });
  assert.equal(parseHotfix(manifest({ critical: undefined }), '0.0.1.9').critical, false);
});

test('a hotfix is only for the exact same version, with a hotfix number', () => {
  assert.equal(parseHotfix(manifest({ version: '0.0.1.8' }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ version: '0.0.1.10' }), '0.0.1.9'), null);
  for (const number of [0, -1, 1.5, '1', null]) assert.equal(parseHotfix(manifest({ number }), '0.0.1.9'), null, `number ${number}`);
  assert.equal(parseHotfix(manifest({ critical: 'yes' }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ files: [] }), '0.0.1.9'), null);
  assert.equal(parseHotfix([manifest()], '0.0.1.9'), null);
});

test('a hotfix can never write outside the allowed app folders', () => {
  for (const p of [
    '../engine/x.js', 'engine/../../x.js', 'engine/./x.js', '/engine/x.js', 'C:/Windows/x.dll', 'C:engine/x.js',
    'engine\\x.js', 'engine//x.js', 'engine/', 'engine', 'vendor/qemu/qemu-system-x86_64.exe', 'images/fc-base-v4.qcow2',
    'app/main/boot.js', 'app/main/main.js', 'package.json', 'engine/x.js.', 'engine/nul', 'engine/COM1.js',
    'engine/x:stream', 'engine/ x.js', 'Engine/x.js', '', null, 42,
  ]) {
    assert.equal(safeHotfixPath(p), null, String(p));
    assert.equal(parseHotfix(manifest({ files: [file({ path: p })] }), '0.0.1.9'), null, String(p));
  }
  for (const p of ['engine/engine.js', 'engine/vm/guest-ubuntu/provision.sh', 'app/ui/js/tab-share.js', 'app/shared/contract.js', 'support/help.txt']) {
    assert.equal(safeHotfixPath(p), p);
  }
});

test('every file needs its size, SHA-256 and download name; sizes are capped; no file twice', () => {
  assert.equal(parseHotfix(manifest({ files: [file({ sha256: 'xyz' })] }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ files: [file({ size: -1 })] }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ files: [file({ size: 21 * 1024 * 1024 })] }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ files: [file({ asset: '../x' })] }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ files: [file({ asset: '..' })] }), '0.0.1.9'), null);
  const big = (i) => file({ path: `engine/f${i}.js`, size: 19 * 1024 * 1024 });
  assert.equal(parseHotfix(manifest({ files: [big(1), big(2), big(3), big(4)] }), '0.0.1.9'), null, 'over 60 MB in all');
  assert.equal(parseHotfix(manifest({ files: [file(), file({ path: 'engine/VM/guest-ubuntu/provision.sh' })] }), '0.0.1.9'), null);
  assert.equal(parseHotfix(manifest({ files: [file({ sha256: 'A'.repeat(64) })] }), '0.0.1.9').files[0].sha256, HASH);
});

// ---------------------------------------------------------------- putting it in at the start (app/main/hotfix-boot.js)

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const TEST_ROOT = path.join(defaultRoot(), 'test');

// An app folder with two files, a hotfix data folder, and a way to stage hotfix <n> like the engine does.
function bootFixture(t) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const base = fs.mkdtempSync(path.join(TEST_ROOT, 'hotfix-boot-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const appDir = path.join(base, 'app');
  const dataDir = path.join(base, 'data');
  const write = (rel, text) => {
    const p = path.join(appDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  write('engine/engine.js', 'old engine');
  write('support/help.txt', 'old help');
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(appDir, ...rel.split('/')), 'utf8');
    } catch {
      return null;
    }
  };
  const stage = (number, files, { version = '0.0.1.9', notes = `fix ${number}`, tamper = null } = {}) => {
    const dir = path.join(dataDir, 'staged', String(number));
    const list = [];
    for (const [rel, text] of Object.entries(files)) {
      const p = path.join(dir, 'files', ...rel.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, tamper === rel ? `${text}!` : text);
      list.push({ path: rel, size: Buffer.byteLength(text), sha256: sha(Buffer.from(text)) });
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version, number, critical: true, notes, files: list }));
  };
  const boot = (version = '0.0.1.9', enabled = true) => createHotfixBoot({ appDir, dataDir, appVersion: version, enabled, log: () => {} });
  const state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  return { appDir, dataDir, read, stage, boot, state };
}

test('a downloaded hotfix goes in at the start, is on trial, and stays once FastCompute runs fine', (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'new engine', 'engine/added.js': 'added' });
  const s = f.boot().atStart();
  assert.deepEqual(s.trial, { number: 1, boots: 1 });
  assert.equal(s.current.number, 1);
  assert.equal(f.read('engine/engine.js'), 'new engine');
  assert.equal(f.read('engine/added.js'), 'added');
  assert.equal(f.read('support/help.txt'), 'old help', 'files not in the hotfix stay as they are');
  assert.equal(fs.existsSync(path.join(f.dataDir, 'staged', '1')), false, 'the download is used up');
  assert.deepEqual(f.state().event, { kind: 'applied', number: 1, notes: 'fix 1', at: f.state().current.at });

  const again = f.boot();
  assert.equal(again.atStart().trial.boots, 2, 'a second start without "it works" counts');
  assert.equal(again.markOk(), true);
  assert.equal(f.state().trial, null);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'backup', '1')), false, 'the backup is not needed any more');
  const later = f.boot().atStart();
  assert.equal(later.trial, null);
  assert.equal(later.current.number, 1);
  assert.equal(f.read('engine/engine.js'), 'new engine');
});

test(`a hotfix that does not let FastCompute start is taken back out at the ${MAX_BOOTS}rd start, and never put in again`, (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'fix 1 engine' });
  f.boot().atStart(); // hotfix 1 goes in (on trial)
  const b1 = f.boot();
  b1.atStart();
  b1.markOk(); // ... and FastCompute ran fine with it
  f.stage(2, { 'engine/engine.js': 'broken engine', 'support/help.txt': 'new help', 'engine/new-file.js': 'x' });
  for (let i = 1; i < MAX_BOOTS; i++) {
    const s = f.boot().atStart();
    assert.equal(s.trial.number, 2);
    assert.equal(f.read('engine/engine.js'), 'broken engine');
  }
  const s = f.boot().atStart();
  assert.equal(s.trial, null);
  assert.equal(s.current.number, 1, 'back on hotfix 1');
  assert.equal(f.read('engine/engine.js'), 'fix 1 engine');
  assert.equal(f.read('support/help.txt'), 'old help');
  assert.equal(f.read('engine/new-file.js'), null, 'files it added are removed');
  const st = f.state();
  assert.deepEqual(st.failed, [2]);
  assert.equal(st.event.kind, 'rolled-back');
  assert.equal(st.event.number, 2);
  assert.match(st.event.reason, /did not start properly 2 times/);

  f.stage(2, { 'engine/engine.js': 'broken engine' });
  assert.equal(f.boot().atStart().trial, null, 'a hotfix that failed is not put in again');
  assert.equal(fs.existsSync(path.join(f.dataDir, 'staged', '2')), false);
});

test('closing FastCompute normally while a hotfix is on trial does not count against it (only crashes do)', (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'fix 1 engine' });
  const first = f.boot();
  assert.equal(first.atStart().trial.number, 1);
  assert.equal(first.cleanExit(), true); // Quit within the trial: this start does not count
  for (let i = 0; i < MAX_BOOTS + 1; i++) {
    const b = f.boot();
    assert.equal(b.atStart().trial?.number, 1, `still on trial after ${i + 1} normal closes`);
    b.cleanExit();
  }
  assert.equal(f.read('engine/engine.js'), 'fix 1 engine');
  assert.deepEqual(f.state().failed, []);
  // Crashes still count: MAX_BOOTS starts that never close normally take it back out.
  for (let i = 1; i < MAX_BOOTS; i++) assert.equal(f.boot().atStart().trial?.number, 1);
  assert.equal(f.boot().atStart().trial, null);
  assert.deepEqual(f.state().failed, [1]);
  // Nothing on trial: a normal close changes nothing.
  const after = f.boot();
  assert.equal(after.atStart().trial, null);
  assert.equal(after.cleanExit(), false);
});

test('main.js can take a hotfix on trial back out (engine crashes), and a broken or changed download is never put in', (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'new engine' });
  const b = f.boot();
  b.atStart();
  assert.equal(b.rollback('the engine stopped (1)'), true);
  assert.equal(f.read('engine/engine.js'), 'old engine');
  assert.equal(b.status().current, null);
  assert.equal(f.state().event.reason, 'the engine stopped (1)');

  f.stage(3, { 'engine/engine.js': 'new engine' }, { tamper: 'engine/engine.js' });
  assert.equal(f.boot().atStart().trial, null);
  assert.equal(f.read('engine/engine.js'), 'old engine', 'a file that does not match the list is not used');
  assert.equal(fs.existsSync(path.join(f.dataDir, 'staged', '3')), false);

  f.stage(4, { 'engine/engine.js': 'new engine' }, { version: '0.0.1.8' });
  assert.equal(f.boot().atStart().trial, null, 'a hotfix for another version is not used');

  // A manifest that names a file outside the allowed folders (written by hand: the engine never stages one).
  const dir = path.join(f.dataDir, 'staged', '5');
  fs.mkdirSync(path.join(dir, 'files', 'app', 'main'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'files', 'app', 'main', 'boot.js'), 'evil');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: '0.0.1.9', number: 5, files: [{ path: 'app/main/boot.js', size: 4, sha256: sha(Buffer.from('evil')) }] }));
  assert.equal(f.boot().atStart().trial, null);
  assert.equal(f.read('app/main/boot.js'), null);
});

test('a start that stopped half way while a hotfix was put in is undone, and the hotfix goes in again cleanly', (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'new engine', 'support/help.txt': 'new help' });
  f.boot().atStart();
  // Make it look like the power went off after the first file: trial not "copied", one file new, one old.
  const st = f.state();
  st.trial.copied = false;
  fs.writeFileSync(path.join(f.dataDir, 'state.json'), JSON.stringify(st));
  fs.writeFileSync(path.join(f.appDir, 'support', 'help.txt'), 'old help');
  f.stage(1, { 'engine/engine.js': 'new engine', 'support/help.txt': 'new help' });
  const s = f.boot().atStart();
  assert.equal(s.trial.number, 1);
  assert.equal(f.read('engine/engine.js'), 'new engine');
  assert.equal(f.read('support/help.txt'), 'new help');
  assert.deepEqual(f.state().failed, [], 'not counted as a failed hotfix');
});

test('a new version forgets the old version\'s hotfixes; a developer copy never changes its own files', (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'new engine' });
  f.boot().atStart();
  const s = f.boot('0.0.2.0').atStart();
  assert.equal(s.current, null);
  assert.equal(s.trial, null);
  assert.equal(f.state().version, '0.0.2.0');
  assert.equal(fs.existsSync(path.join(f.dataDir, 'backup')), false);

  const g = bootFixture(t);
  g.stage(1, { 'engine/engine.js': 'new engine' });
  assert.equal(g.boot('0.0.1.9', false).atStart().trial, null);
  assert.equal(g.read('engine/engine.js'), 'old engine');
});

test('installing the same version again (the setup puts its own files back) is noticed, and the hotfix goes in again', (t) => {
  const f = bootFixture(t);
  f.stage(1, { 'engine/engine.js': 'new engine', 'engine/added.js': 'added' });
  f.boot().atStart();
  const b = f.boot();
  b.atStart();
  b.markOk();
  const engineFile = path.join(f.appDir, 'engine', 'engine.js');
  fs.utimesSync(engineFile, new Date(2026, 0, 1), new Date(2026, 0, 1));
  assert.equal(f.boot().atStart().current.number, 1, 'the same file with only a new time is still the hotfix');

  fs.writeFileSync(engineFile, 'old engine'); // same size as "new engine": only its content tells
  fs.rmSync(path.join(f.appDir, 'engine', 'added.js'));
  const s = f.boot().atStart();
  assert.equal(s.current, null);
  assert.equal(s.trial, null);
  assert.equal(f.state().event, null, 'no "Important notice" about a fix that is not there any more');
  assert.equal(f.read('engine/engine.js'), 'old engine');

  f.stage(1, { 'engine/engine.js': 'new engine', 'engine/added.js': 'added' });
  assert.equal(f.boot().atStart().trial.number, 1, 'the engine downloads it again and it goes in again');
  assert.equal(f.read('engine/engine.js'), 'new engine');
  assert.equal(f.read('engine/added.js'), 'added');
});

// ---------------------------------------------------------------- downloading it (engine/hotfix.js)

const KEYS = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PUBLIC_PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A stand-in for GitHub's release downloads: releases/download/V<version>/<name>.
async function releaseSite(t) {
  const site = { files: new Map(), hits: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    site.hits.push(u.pathname);
    const body = site.files.get(u.pathname);
    if (!body) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  site.base = `http://127.0.0.1:${server.address().port}`;
  site.publish = (number, files, { version = '0.0.1.9', critical = true, notes = `Fix ${number}.`, badSig = false, wrong = null } = {}) => {
    const list = Object.entries(files).map(([rel, text], i) => {
      const asset = `hf${number}-${i}-${path.basename(rel)}`;
      site.files.set(`/releases/download/V${version}/${asset}`, Buffer.from(wrong === rel ? text.replace(/.$/, (c) => (c === 'x' ? 'y' : 'x')) : text));
      return { path: rel, size: Buffer.byteLength(text), sha256: sha(Buffer.from(text)), asset };
    });
    const json = Buffer.from(JSON.stringify({ app: 'FastCompute', version, number, critical, notes, files: list }));
    site.files.set(`/releases/download/V${version}/hotfix.json`, json);
    const signed = badSig ? Buffer.concat([json, Buffer.from(' ')]) : json;
    site.files.set(`/releases/download/V${version}/hotfix.json.sig`, crypto.sign('sha256', signed, KEYS.privateKey).toString('base64'));
  };
  return site;
}

function engineFixture(t, site, opts = {}) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(TEST_ROOT, 'hotfix-engine-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const restarts = [];
  const logs = [];
  const hf = new HotfixUpdater({
    appVersion: '0.0.1.9', dataDir, baseUrl: site.base, publicKeyPem: PUBLIC_PEM,
    restart: async (o) => { restarts.push(o); }, log: (l) => logs.push(l),
    pollMs: 10, maxWaitMs: 5000, restartDelayMs: 1, ...opts,
  });
  t.after(() => hf.stop());
  const staged = (n, rel) => path.join(dataDir, 'hotfix', 'staged', String(n), ...(rel ? ['files', ...rel.split('/')] : []));
  return { hf, dataDir, restarts, logs, staged };
}

test('a critical hotfix is downloaded and checked, then FastCompute restarts to put it in', async (t) => {
  const site = await releaseSite(t);
  const e = engineFixture(t, site);
  assert.equal(await e.hf.check(), null, 'no hotfix yet (404)');
  site.publish(1, { 'engine/engine.js': 'new engine', 'support/help.txt': 'new help' });
  const r = await e.hf.check();
  assert.deepEqual(r, { number: 1, notes: 'Fix 1.' });
  await sleep(50);
  assert.deepEqual(e.restarts, [{ number: 1 }]);
  assert.equal(fs.readFileSync(e.staged(1, 'engine/engine.js'), 'utf8'), 'new engine');
  const man = JSON.parse(fs.readFileSync(path.join(e.staged(1), 'manifest.json'), 'utf8'));
  assert.deepEqual(man.files.map((x) => x.path), ['engine/engine.js', 'support/help.txt']);
  assert.equal(man.notes, 'Fix 1.');
  assert.ok(fs.existsSync(path.join(e.staged(1), 'hotfix.json')) && fs.existsSync(path.join(e.staged(1), 'hotfix.json.sig')),
    'the signed list is kept with the download');

  // ... and the start-up part puts exactly that in.
  const appDir = path.join(e.dataDir, 'app');
  fs.mkdirSync(path.join(appDir, 'engine'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'engine', 'engine.js'), 'old engine');
  const b = createHotfixBoot({ appDir, dataDir: path.join(e.dataDir, 'hotfix'), appVersion: '0.0.1.9', log: () => {} });
  assert.equal(b.atStart().trial.number, 1);
  assert.equal(fs.readFileSync(path.join(appDir, 'engine', 'engine.js'), 'utf8'), 'new engine');
  assert.equal(fs.readFileSync(path.join(appDir, 'support', 'help.txt'), 'utf8'), 'new help');

  // The installed app's tamper lock accepts exactly these files, because the signed list was kept.
  const signed = readSignedHotfixes(path.join(e.dataDir, 'hotfix'), '0.0.1.9', PUBLIC_PEM);
  assert.deepEqual([...signed.keys()].sort(), ['resources/app/engine/engine.js', 'resources/app/support/help.txt']);
  assert.deepEqual(signed.get('resources/app/engine/engine.js'), [{ size: 10, sha256: sha(Buffer.from('new engine')) }]);
  assert.equal(readSignedHotfixes(path.join(e.dataDir, 'hotfix'), '0.0.2.1', PUBLIC_PEM).size, 0, 'only for its own version');

  // After that start: the engine shows the "Important notice" once and knows hotfix 1 is in.
  const after = new HotfixUpdater({ appVersion: '0.0.1.9', dataDir: e.dataDir, baseUrl: site.base, publicKeyPem: PUBLIC_PEM });
  assert.equal(after.current(), 1);
  assert.deepEqual(after.notice(), { kind: 'applied', number: 1, notes: 'Fix 1.' });
  after.noticeSeen();
  assert.equal(after.notice(), null);
  const next = new HotfixUpdater({ appVersion: '0.0.1.9', dataDir: e.dataDir, baseUrl: site.base, publicKeyPem: PUBLIC_PEM });
  assert.equal(next.notice(), null, 'seen stays seen');
  assert.equal(await next.check(), null, 'hotfix 1 is already in');
});

test('a hotfix that is not signed right, not critical or has a changed file is not used', async (t) => {
  const site = await releaseSite(t);
  const e = engineFixture(t, site);
  site.publish(1, { 'engine/engine.js': 'x' }, { badSig: true });
  assert.equal(await e.hf.check(), null);
  site.publish(1, { 'engine/engine.js': 'x' }, { critical: false });
  assert.equal(await e.hf.check(), null);
  assert.ok(e.logs.some((l) => /not marked critical/.test(l)));
  site.publish(1, { 'engine/engine.js': 'x' }, { version: '0.0.1.8' });
  assert.equal(await e.hf.check(), null, 'only the release of this version counts');
  site.publish(1, { 'engine/engine.js': 'x' }, { wrong: 'engine/engine.js' });
  assert.equal(await e.hf.check(), null);
  assert.ok(e.logs.some((l) => /does not match hotfix\.json/.test(l)));
  assert.equal(fs.existsSync(e.staged(1)), false, 'nothing half downloaded is left');
  await sleep(30);
  assert.deepEqual(e.restarts, []);
});

test('the restart waits while people use this PC, at most 1 hour (here: a short test limit)', async (t) => {
  // Waits for what should happen instead of fixed sleeps (the full test run keeps the CPU busy).
  const until = async (fn, ms) => {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await sleep(10);
    return fn();
  };
  const site = await releaseSite(t);
  let busy = 2;
  const e = engineFixture(t, site, { busy: () => busy });
  site.publish(1, { 'engine/engine.js': 'x' });
  await e.hf.check();
  assert.equal(e.hf.status().phase, 'waiting');
  await sleep(150);
  assert.deepEqual(e.restarts, [], 'still busy');
  busy = 0;
  assert.ok(await until(() => e.restarts.length > 0, 3000), 'goes as soon as nobody uses this PC');
  assert.deepEqual(e.restarts, [{ number: 1 }]);
  assert.ok(!e.logs.some((l) => /restarting anyway/.test(l)));

  const site2 = await releaseSite(t);
  const e2 = engineFixture(t, site2, { busy: () => 1, maxWaitMs: 300 });
  site2.publish(1, { 'engine/engine.js': 'x' });
  const started = Date.now();
  await e2.hf.check();
  assert.deepEqual(e2.restarts, []);
  assert.ok(await until(() => e2.restarts.length > 0, 5000), 'after the time limit it restarts anyway');
  assert.ok(Date.now() - started >= 300, 'not before the time limit');
  assert.deepEqual(e2.restarts, [{ number: 1 }]);
  assert.ok(e2.logs.some((l) => /restarting anyway/.test(l)));
});