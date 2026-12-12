'use strict';
// The bundled QEMU and Tor must not need any DLL that only developer PCs have (Problem_78: QEMU exited with
// 0xC0000135 on normal PCs because OpenSSL 3 DLLs were missing from vendor\qemu).
const test = require('node:test');
const assert = require('node:assert');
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
  assert.equal(writeFileList(app), MIN_KEEP + 3);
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