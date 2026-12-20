'use strict';
// The installed app's tamper lock (app/guard/check.js): the list of shipped files, signed hotfixes, extra and missing
// files, and the loader check (in a separate process: it changes how that process loads files).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createGuard, hashTree, describe, debugSwitch } = require('../app/guard/check');

const KEYS = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PUBLIC_PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function fakeInstall(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (rel, text) => {
    const f = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  put('FastCompute.exe', 'exe');
  put('resources/app.asar', 'asar');
  put('resources/app/package.json', '{"version":"0.0.2.1"}');
  put('resources/app/engine/a.js', "module.exports = 'a';\n");
  put('resources/app/engine/b.js', "module.exports = require('./a') + 'b';\n");
  put('resources/app/app/ui/x.js', 'ui');
  put('vendor/qemu/qemu.exe', 'qemu');
  put('locales/en-US.pak', 'pak');
  put('images/fc-base-v4.qcow2', 'disk');
  put('unins000.exe', 'uninstaller');
  const manifest = { version: '0.0.2.1', key: PUBLIC_PEM, files: hashTree(dir) };
  const data = path.join(dir, 'data', 'hotfix');
  fs.rmSync(path.join(dir, 'data'), { recursive: true, force: true });
  return { dir, put, manifest, data, file: (rel) => path.join(dir, ...rel.split('/')) };
}

function signHotfix(data, number, json, { badSig = false } = {}) {
  const d = path.join(data, 'signed', String(number));
  fs.mkdirSync(d, { recursive: true });
  const bytes = Buffer.from(JSON.stringify(json));
  fs.writeFileSync(path.join(d, 'hotfix.json'), bytes);
  const sig = crypto.sign('sha256', badSig ? Buffer.concat([bytes, Buffer.from(' ')]) : bytes, KEYS.privateKey);
  fs.writeFileSync(path.join(d, 'hotfix.json.sig'), sig.toString('base64'));
}

test('the list has every shipped file except the ones that change by themselves', (t) => {
  const f = fakeInstall(t);
  assert.deepEqual(Object.keys(f.manifest.files), [
    'locales/en-US.pak', 'resources/app/app/ui/x.js', 'resources/app/engine/a.js', 'resources/app/engine/b.js',
    'resources/app/package.json', 'vendor/qemu/qemu.exe',
  ]);
  assert.deepEqual(f.manifest.files['resources/app/engine/a.js'], [22, sha(Buffer.from("module.exports = 'a';\n"))]);
  const g = createGuard({ installDir: f.dir, manifest: f.manifest, dataDir: f.data });
  assert.deepEqual(g.checkAllSync(), []);
});

test('a changed, extra or missing file is found (extra files only count in the program and in Tor/QEMU)', async (t) => {
  const f = fakeInstall(t);
  const logs = [];
  const g = createGuard({ installDir: f.dir, manifest: f.manifest, dataDir: f.data, log: (l) => logs.push(l) });
  f.put('resources/app/engine/a.js', "module.exports = 'cheat';\n");
  f.put('resources/app/engine/node_modules/ssh2/index.js', 'evil');
  f.put('vendor/qemu/version.dll', 'planted');
  fs.rmSync(f.file('resources/app/app/ui/x.js'));
  f.put('version.dll', 'next to the exe');
  f.put('resources/app/engine/desktop.ini', 'explorer');
  f.put('resources/app/engine/a.js.hotfix-tmp', 'half copy');
  f.put('images/new.qcow2', 'a new disk');
  f.put('vendor/downloads/ubuntu-26.04-server-cloudimg-amd64.img.part', 'a download the app is making');
  const want = [
    'resources/app/engine/a.js: it was changed',
    'resources/app/engine/node_modules/ssh2/index.js: it is not part of FastCompute',
    'vendor/qemu/version.dll: it is not part of FastCompute',
    'resources/app/app/ui/x.js: it is missing',
  ].sort();
  assert.deepEqual(describe(g.checkAllSync()).split('; ').sort(), want);
  assert.deepEqual(describe(await g.checkAll()).split('; ').sort(), want);
  assert.ok(logs.some((l) => l.includes('version.dll (left by an update?)')), 'an extra file next to FastCompute.exe is only logged');
});

test('a file a signed hotfix for this version names is accepted; a bad signature, other version or path is not', (t) => {
  const f = fakeInstall(t);
  const g = createGuard({ installDir: f.dir, manifest: f.manifest, dataDir: f.data });
  const fixed = Buffer.from("module.exports = 'fixed';\n");
  const added = Buffer.from('new help');
  const entry = (p, b) => ({ path: p, size: b.length, sha256: sha(b), asset: 'x' });
  assert.equal(g.verify(f.file('resources/app/engine/a.js'), fixed).ok, false, 'no hotfix yet');

  signHotfix(f.data, 1, { version: '0.0.2.1', number: 1, files: [entry('engine/a.js', fixed), entry('support/help.txt', added)] });
  assert.equal(g.verify(f.file('resources/app/engine/a.js'), fixed).ok, true, 'found right away (read again)');
  assert.equal(g.verify(f.file('resources/app/support/help.txt'), added).ok, true, 'a file the hotfix adds');
  assert.equal(g.verify(f.file('resources/app/engine/a.js'), fs.readFileSync(f.file('resources/app/engine/a.js'))).ok, true,
    'the shipped file still counts (a hotfix taken back out)');
  assert.deepEqual(g.verify(f.file('resources/app/engine/a.js'), Buffer.from('other')), { ok: false, rel: 'resources/app/engine/a.js', why: 'it was changed' });

  const evil = Buffer.from('evil');
  signHotfix(f.data, 2, { version: '0.0.2.1', number: 2, files: [entry('engine/b.js', evil)] }, { badSig: true });
  signHotfix(f.data, 3, { version: '0.0.2.0', number: 3, files: [entry('engine/b.js', evil)] });
  signHotfix(f.data, 4, { version: '0.0.2.1', number: 4, files: [entry('app/main/main.js', evil), entry('../engine/b.js', evil)] });
  const g2 = createGuard({ installDir: f.dir, manifest: f.manifest, dataDir: f.data });
  assert.equal(g2.verify(f.file('resources/app/engine/b.js'), evil).ok, false);
  assert.equal(g2.verify(f.file('resources/app/app/main/main.js'), evil).ok, false, 'hotfixes never change app/main');
  assert.equal(g2.verify(path.join(os.tmpdir(), 'x.js'), evil).ok, false, 'outside the app');
});

test('the loader check: shipped files load, a changed file stops the process, files from elsewhere are not found', (t) => {
  const f = fakeInstall(t);
  const outside = path.join(f.dir, 'outside.js');
  fs.writeFileSync(outside, "module.exports = 'outside';\n");
  fs.writeFileSync(path.join(f.dir, 'manifest.json'), JSON.stringify(f.manifest));
  const script = `
    const path = require('node:path');
    const { createGuard } = require(${JSON.stringify(path.join(__dirname, '..', 'app', 'guard', 'check.js'))});
    const dir = process.argv[1];
    const g = createGuard({ installDir: dir, manifest: require(path.join(dir, 'manifest.json')), dataDir: path.join(dir, 'data') });
    g.installHook((p) => { console.log('TAMPERED ' + p.map((x) => x.rel + ': ' + x.why).join('; ')); process.exit(86); });
    console.log('loaded ' + require(path.join(dir, 'resources', 'app', 'engine', 'b.js')));
    try { require(path.join(dir, 'outside.js')); console.log('outside loaded'); } catch (e) { console.log('outside: ' + e.code); }
    console.log('json ' + require(path.join(dir, 'resources', 'app', 'package.json')).version);
    require('node:fs').writeFileSync(path.join(dir, 'resources', 'app', 'engine', 'c.js'), 'module.exports = 1;');
    require(path.join(dir, 'resources', 'app', 'engine', 'c.js'));
    console.log('not reached');
  `;
  const r = spawnSync(process.execPath, ['-e', script, f.dir], { encoding: 'utf8' });
  assert.equal(r.status, 86, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
    'loaded ab',
    'outside: MODULE_NOT_FOUND',
    'json 0.0.2.1',
    'TAMPERED resources/app/engine/c.js: it is not part of FastCompute',
  ]);

  f.put('resources/app/engine/a.js', "module.exports = 'cheat';\n");
  const r2 = spawnSync(process.execPath, ['-e', script, f.dir], { encoding: 'utf8' });
  assert.equal(r2.status, 86, r2.stderr);
  assert.deepEqual(r2.stdout.trim().split(/\r?\n/), ['TAMPERED resources/app/engine/a.js: it was changed']);
});

test('debugging switches are refused however Chromium reads them (--, - or /, any case); the app\'s own switches are not', () => {
  // (Electron 45 checked by hand: "-remote-debugging-port=0" and "/REMOTE-DEBUGGING-PORT=0" both opened DevTools)
  for (const a of ['--remote-debugging-port=9222', '-remote-debugging-port=9222', '/REMOTE-DEBUGGING-PORT=0', ' -remote-debugging-pipe ',
    '\u0085/remote-debugging-address=0.0.0.0', '-js-flags=--allow-natives-syntax', '/Js-Flags', '-inspect', '/inspect-brk=9229',
    '-INSPECT-PORT=1', '/debug', '-debug-brk']) {
    assert.match(String(debugSwitch(['--hidden', a])), /^--(remote-debugging-(port|pipe|address)|js-flags|inspect(-brk|-port)?|debug(-brk)?)$/, a);
  }
  assert.equal(debugSwitch(['/Remote-Debugging-Port=9222']), '--remote-debugging-port');
  for (const a of ['--hidden', '--profile=test', '--fc-self-test=C:\\out.json', 'fastcompute://signin?x=1', 'C:\\inspect',
    '--remote-debugging-portal=1', '--debug-log', '---inspect', '-/inspect', 'remote-debugging-port=1', '--inspect 9229']) {
    assert.equal(debugSwitch([a]), null, a);
  }
  // Chromium's own reading counts too (whatever the argument looked like).
  assert.equal(debugSwitch(['--hidden'], (name) => name === 'js-flags'), '--js-flags');
  assert.equal(debugSwitch(['--hidden'], () => false), null);
});
