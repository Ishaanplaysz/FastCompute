'use strict';
// The bundled QEMU and Tor must not need any DLL that only developer PCs have (Problem_78: QEMU exited with
// 0xC0000135 on normal PCs because OpenSSL 3 DLLs were missing from vendor\qemu).
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const deps = require('../scripts/qemu-deps.js');

const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const vendor = path.join(process.env.LOCALAPPDATA || '', 'FastCompute', 'vendor');

test('reads the DLLs a Windows program imports', { skip: process.platform !== 'win32' }, () => {
  const names = deps.peImports(path.join(sys32, 'notepad.exe')).map((n) => n.toLowerCase());
  assert.ok(names.includes('user32.dll'), names.join(', '));
  assert.deepStrictEqual(deps.peImports(__filename), []);
});

test('finds a DLL that is not in the folder or in Windows', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-pe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = fs.readFileSync(path.join(sys32, 'notepad.exe'));
  fs.writeFileSync(path.join(dir, 'app.exe'), exe);
  assert.deepStrictEqual(deps.missingDlls(dir), []);
  const missing = deps.missingDlls(dir, { system32: dir });
  assert.ok(missing.some((m) => m.dll.toLowerCase() === 'user32.dll'), JSON.stringify(missing));
  assert.ok(missing.every((m) => m.neededBy.includes('app.exe')));
});

const qemuDir = path.join(vendor, 'qemu');
const haveQemu = process.platform === 'win32' && fs.existsSync(path.join(qemuDir, 'qemu-system-x86_64.exe'));
test('bundled QEMU and Tor have every DLL and QEMU starts with a clean PATH', { skip: !haveQemu && 'no vendor folder on this PC' }, () => {
  assert.deepStrictEqual(deps.missingDlls(qemuDir), []);
  const torDir = path.join(vendor, 'tor', 'tor');
  if (fs.existsSync(torDir)) assert.deepStrictEqual(deps.missingDlls(torDir), []);
  const r = deps.cleanPathCheck(qemuDir);
  assert.ok(r.ok, `exit ${r.code}`);
});

test('hotfix lists skip nested analysis caches without dropping neighbouring program files', (t) => {
  const { hotfixableFiles } = require('../scripts/make-hotfix');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-build-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cached = 'engine/net/graphify-out/cache/ast/tree.json';
  const source = 'engine/net/graphify-output.js';
  fs.mkdirSync(path.dirname(path.join(dir, cached)), { recursive: true });
  fs.writeFileSync(path.join(dir, cached), '{}');
  fs.writeFileSync(path.join(dir, source), 'module.exports = {};');
  assert.deepStrictEqual(Object.keys(hotfixableFiles(dir)), [source]);
  assert.throws(() => execFileSync(process.execPath, [
    require.resolve('../scripts/make-hotfix'), '--number', '1', '--notes', path.join(dir, source), '--files', cached,
  ], { env: { ...process.env, LOCALAPPDATA: dir }, stdio: 'pipe' }), /excluded from the installer and hotfixes/);
});

function issOnly(local, ...args) {
  execFileSync(process.execPath, [require.resolve('../scripts/build-installer'), '--iss-only', ...args], {
    env: { ...process.env, LOCALAPPDATA: local }, stdio: 'pipe',
  });
}

test('private builds never reuse the regular setup, shortcuts or another candidate workspace', (t) => {
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-build-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'FastCompute');
  const shared = path.join(root, 'installer');
  const build = (...args) => issOnly(tmp, ...args);
  build();
  const iss = path.join(shared, 'FastCompute.iss');
  const release = fs.readFileSync(iss, 'utf8');
  assert.match(release, /^DefaultDirName=\{localappdata\}\\Programs\\FastCompute$/m);
  assert.match(release, /\{autodesktop\}\\FastCompute"/);
  assert.doesNotMatch(release, /FastCompute-Candidates/);
  fs.writeFileSync(iss, 'existing installer');
  assert.throws(() => build('--candidate', '--out', shared), /omit --out/);
  build('--candidate');
  build('--candidate');
  assert.equal(fs.readFileSync(iss, 'utf8'), 'existing installer');
  const candidates = path.join(root, 'release-candidates');
  const folders = fs.readdirSync(candidates);
  assert.equal(folders.length, 2);
  const ids = new Set([/^AppId=(.+)$/m.exec(release)[1]]);
  for (const folder of folders) {
    const workspace = path.join(candidates, folder);
    const text = fs.readFileSync(path.join(workspace, 'FastCompute.iss'), 'utf8');
    ids.add(/^AppId=(.+)$/m.exec(text)[1]);
    assert.ok(text.includes(`OutputDir=${path.join(workspace, 'output')}`));
    assert.ok(text.includes(`LicenseFile=${path.join(workspace, 'terms-for-setup.txt')}`));
    assert.ok(text.includes(`Source: "${path.join(workspace, 'stage', 'app')}`));
    assert.match(text, /^DefaultDirName=\{localappdata\}\\Programs\\FastCompute Candidate [\da-f]+$/m);
    assert.match(text, /function PrepareToInstall/);
    const id = /^AppId=\{\{([\da-f-]+)\}$/m.exec(text)[1];
    assert.ok(text.includes(`Type: dirifempty; Name: "{localappdata}\\FastCompute-Candidates\\${id}\\Microsoft\\Windows\\Caches"`));
    assert.doesNotMatch(text, /\{autodesktop\}|\{autoprograms\}\\FastCompute"|\[Run\]|FastCompute-Setup-|SignTool=/);
  }
  assert.equal(ids.size, 3);
});

test('the setup window shows the whole Terms, without characters it could not draw', (t) => {
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-terms-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  issOnly(tmp);
  const shared = path.join(tmp, 'FastCompute', 'installer');
  const shown = path.join(shared, 'terms-for-setup.txt');
  assert.ok(fs.readFileSync(path.join(shared, 'FastCompute.iss'), 'utf8').includes(`LicenseFile=${shown}`));
  const terms = fs.readFileSync(path.join(__dirname, '..', 'legal', 'terms.txt'), 'utf8');
  assert.equal(fs.readFileSync(shown, 'utf8'), `\uFEFF${terms}`); // (Inno Setup needs the BOM to read it as UTF-8)
  assert.doesNotMatch(terms, /[^\r\n\x20-\x7E\u2014]/);
});

test('installer: only private GPU-PV seals select a candidate profile and hub', () => {
  const { buildIdentity } = require('../scripts/build-installer');
  const id = randomUUID(), probeSha256 = 'a'.repeat(64), rootSha256 = 'b'.repeat(64);
  const args = ['--gpu-pv', id, probeSha256, rootSha256];
  assert.deepStrictEqual(buildIdentity([]), {});
  assert.strictEqual(buildIdentity(['--candidate']).candidate.gpuPv, undefined);
  const gnomeRootSha256 = 'c'.repeat(64);
  for (const gpuPv of [{ probeSha256, rootSha256 }, { probeSha256, rootSha256, gnomeRootSha256 }]) {
    const flags = ['--gpu-pv', id, ...Object.values(gpuPv)];
    assert.deepStrictEqual(buildIdentity(flags), { gpuPvRelease: { id, gpuPv } });
    const { candidate, gpuPvRelease } = buildIdentity(['--candidate', ...flags]);
    assert.strictEqual(gpuPvRelease, undefined);
    assert.strictEqual(candidate.id, id);
    assert.ok(Number.isInteger(candidate.port));
    assert.deepStrictEqual(candidate.gpuPv, gpuPv);
  }
  for (const prefix of [[], ['--candidate']]) {
    for (const bad of [rootSha256, probeSha256, '', 'gnome.vhdx', gnomeRootSha256.toUpperCase()]) {
      assert.throws(() => buildIdentity([...prefix, ...args, bad]), /FCPV6/);
    }
    for (const bad of [args.slice(0, 3), args.with(1, '..'), args.with(1, '7b6c3e5a-2f1d-4b8e-9c3a-fa57c0a0e001'),
      args.with(1, `26491d7a${id.slice(8)}`), args.with(0, '--gpu-pv-terminal'), args.with(2, 'file.vhdx'),
      args.with(3, probeSha256), [...args, '--out', 'other']]) {
      assert.throws(() => buildIdentity([...prefix, ...bad]), /FCPV6/);
    }
  }
});

test('installer: both GPU-PV variants seal the worker payload and reject disks even under images',
  { skip: process.platform !== 'win32' }, t => {
    const { buildIdentity, stageDesktop, buildManifest } = require('../scripts/build-installer');
    const { gpuPvBuild } = require('../app/guard/check');
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-pv-payload-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    t.mock.method(require('node:child_process'), 'spawnSync', (exe, args) => {
      assert.equal(path.basename(exe), 'csc.exe');
      fs.writeFileSync(args.find(a => a.startsWith('/out:')).slice(5), 'test DLL');
      return { status: 0 };
    });
    const id = randomUUID();
    const flags = ['--gpu-pv', id, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
    for (const mode of [buildIdentity(flags), buildIdentity(['--candidate', ...flags])]) {
      const install = path.join(tmp, mode.candidate ? 'private' : 'regular');
      const app = path.join(install, 'resources', 'app');
      fs.mkdirSync(app, { recursive: true });
      stageDesktop(app, gpuPvBuild(mode));
      const manifest = buildManifest(install, mode);
      assert.deepStrictEqual(gpuPvBuild(manifest), gpuPvBuild(mode));
      assert.deepStrictEqual(Object.keys(manifest.files).map(file => path.basename(file)), [
        'gpu-pv-app.js', 'gpu-pv-bridge.dll', 'gpu-pv-candidate.json', 'gpu-pv-pair.js', 'gpu-pv-session.js',
        'gpu-pv-smoke.ps1', 'gpu-pv-test.ps1', 'gpu-pv-worker.js',
      ]);
      const changed = buildIdentity(flags.with(2, 'd'.repeat(64)));
      assert.throws(() => buildManifest(install, changed), /does not match/);
      fs.mkdirSync(path.join(install, 'images'));
      fs.writeFileSync(path.join(install, 'images', 'root.VHDX'), 'not for distribution');
      assert.throws(() => buildManifest(install, mode), /Cannot package a local VHDX/);
    }
  });

test('installer: verify local templates for both identities, retry only the same idle candidate',
  { skip: process.platform !== 'win32' || process.arch !== 'x64' }, t => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-pv-iss-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const id = randomUUID(), tag = id.slice(0, 8);
    const templates = path.join(tmp, 'FastCompute-GpuPv', id);
    fs.mkdirSync(templates, { recursive: true });
    const disk = sha => path.join(templates, `FastCompute-PV-${sha}.vhdx`);
    const [probe, xfce, gnome, newer] = ['probe', 'xfce', 'gnome', 'new probe'].map(text => {
      const hash = createHash('sha256').update(text).digest('hex');
      fs.writeFileSync(disk(hash), text);
      return hash;
    });
    const flags = ['--gpu-pv', id, probe, xfce, gnome];
    const build = (...args) => issOnly(tmp, ...args);
    const release = path.join(tmp, 'FastCompute', 'installer', 'FastCompute.iss');
    assert.throws(() => build(...flags.with(2, 'f'.repeat(64))), /ENOENT/);
    fs.writeFileSync(disk(gnome), 'wrong');
    for (const prefix of [[], ['--candidate']]) {
      assert.throws(() => build(...prefix, ...flags), /matching local FCPV6 template/);
    }
    assert.ok(!fs.existsSync(release));
    fs.writeFileSync(disk(gnome), 'gnome');
    build(...flags);
    const regular = fs.readFileSync(release, 'utf8');
    assert.match(regular, /^AppId=\{\{7B6C3E5A-2F1D-4B8E-9C3A-FA57C0A0E001\}$/m);
    assert.match(regular, /^DefaultDirName=\{localappdata\}\\Programs\\FastCompute$/m);
    assert.match(regular, /Check: IsUpdate/);
    assert.doesNotMatch(regular, /FastCompute-Candidates|CandidateUpdateProblem/);

    const workspace = path.join(tmp, 'FastCompute', 'release-candidates', `V${require('../package.json').version}-${tag}`);
    const iss = path.join(workspace, 'FastCompute.iss');
    const install = path.join(tmp, 'Programs', `FastCompute Candidate ${tag}`);
    const data = path.join(tmp, 'FastCompute-Candidates', id, 'FastCompute');
    const metadata = path.join(install, 'resources', 'app', 'scripts', 'gpu-pv-candidate.json');
    const pending = path.join(data, 'gpu-pv-pending');
    const retry = () => build('--candidate', ...flags.with(2, newer));
    build('--candidate', ...flags);
    const first = fs.readFileSync(iss, 'utf8');
    assert.ok(first.includes(`AppId={{${id}}`));
    assert.ok(first.includes(`FastCompute-Candidates\\${id}\\FastCompute\\gpu-pv-pending`));
    assert.match(first, /CandidateBusy\(Exe\).*CandidateBusy\(ExpandConstant/);
    assert.match(first, /Result := CandidateUpdateProblem;/);
    const owner = path.join(workspace, 'gpu-pv-workspace.json');
    const original = fs.readFileSync(owner, 'utf8');
    const collision = `${tag}${randomUUID().slice(8)}`;
    fs.writeFileSync(owner, JSON.stringify({ id: collision, port: 25000 }));
    assert.throws(retry, /Not the workspace/);
    fs.writeFileSync(owner, original);
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'keep'), 'profile');
    fs.mkdirSync(path.dirname(metadata), { recursive: true });
    fs.writeFileSync(metadata, JSON.stringify({ candidateId: collision }));
    assert.throws(retry, /different installed candidate/);
    fs.writeFileSync(metadata, JSON.stringify({ candidateId: id, probeSha256: probe, rootSha256: xfce, gnomeRootSha256: gnome }));
    fs.writeFileSync(pending, 'unresolved');
    assert.throws(retry, /gpu-pv-pending/);
    assert.equal(fs.readFileSync(pending, 'utf8'), 'unresolved');
    fs.unlinkSync(pending);
    for (const dir of [install, path.join(workspace, 'stage', 'app')]) {
      fs.mkdirSync(dir, { recursive: true });
      const exe = path.join(dir, 'FastCompute.exe');
      fs.writeFileSync(exe, 'not an executable');
      fs.chmodSync(exe, 0o444);
      try {
        assert.throws(retry, /Quit FastCompute Candidate/);
      } finally {
        fs.chmodSync(exe, 0o644);
      }
    }
    assert.equal(fs.readFileSync(iss, 'utf8'), first, 'refused retries did not rewrite the script');
    retry();
    assert.ok(fs.readFileSync(iss, 'utf8').includes(`AppId={{${id}}`));
    assert.equal(fs.readFileSync(owner, 'utf8'), original);
    // Candidates built before the workspace marker have only the sealed manifest.
    const lock = path.join(workspace, 'tamper-lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'manifest.json'), JSON.stringify({
      candidate: { id, port: 28373, gpuPv: { probeSha256: probe, rootSha256: xfce } },
    }));
    fs.unlinkSync(owner);
    retry();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(owner, 'utf8')), { id, port: 28373 });
    assert.equal(fs.readFileSync(path.join(data, 'keep'), 'utf8'), 'profile');
    assert.equal(fs.readFileSync(release, 'utf8'), regular);
  });

// The installer (scripts/build-installer.js) no longer deletes the old program before copying (Problem_85: a setup
// stopped half way left FastCompute broken). After copying, it removes old files that are not in fc-files.txt, so
// that list must name every new file exactly as setup compares them: lower case, backslashes, from the app folder.
test('installer: fc-files.txt lists every new program file the way setup compares them, or the build stops', (t) => {
  const os = require('node:os');
  const { writeFileList, innoScript, MIN_KEEP } = require('../scripts/build-installer.js');
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-filelist-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const put = (rel) => {
    fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
    fs.writeFileSync(path.join(app, rel), 'x');
  };
  put('FastCompute.exe');
  put('images/fc-base-v1.qcow2');
  for (let i = 0; i < MIN_KEEP; i++) put(`resources/app/engine/F${i}.js`);
  assert.throws(() => writeFileList(app), /would not list resources\\app\\package\.json/);
  put('resources/app/package.json');
  put('locales/en-US.pak');
  put('vendor/qemu/Qemu-System-x86_64.exe');
  const dirs = [];
  assert.equal(writeFileList(app, dirs), MIN_KEEP + 3);
  const iss = innoScript({ ico: null, large: [], small: [] }, null, dirs);
  const registered = [...iss.matchAll(/^Name: "(\{app\}.*?)"; Flags: uninsalwaysuninstall$/gm)].map((m) => m[1]);
  assert.deepStrictEqual(registered, ['{app}', '{app}\\resources', '{app}\\resources\\app',
    '{app}\\resources\\app\\engine', '{app}\\locales', '{app}\\vendor', '{app}\\vendor\\qemu']);
  assert.doesNotMatch(iss, /Type: filesandordirs/i);
  const list = fs.readFileSync(path.join(app, 'fc-files.txt'), 'utf8').split('\r\n').filter(Boolean);
  assert.ok(list.includes('resources\\app\\package.json'));
  assert.ok(list.includes('vendor\\qemu\\qemu-system-x86_64.exe'), 'lower case');
  assert.ok(list.includes('resources\\app\\engine\\f0.js'));
  assert.ok(!list.some((l) => /^(fastcompute\.exe|images\\)/.test(l)), 'only resources, locales and vendor (never images)');
  // setup's check uses the same file name, in Pascal (no backslash escapes there)
  assert.match(innoScript({ ico: null, large: [], small: [] }, null), /Keep\.IndexOf\('resources\\app\\package\.json'\) >= 0/);

  fs.rmSync(path.join(app, 'resources', 'app', 'engine'), { recursive: true });
  assert.throws(() => writeFileList(app), /only 3 program files/);
});