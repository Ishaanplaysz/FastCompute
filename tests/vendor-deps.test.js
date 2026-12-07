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
