'use strict';
// Makes sure the bundled QEMU folder has every DLL it needs, and checks any folder of Windows programs for
// DLLs that are not there.
//
// Why: the QEMU build in vendor\qemu (11.2.0-rc1) ships libcrypto-4-x64.dll, but libspice-server-1.dll and
// libu2f-emu-0.dll still need OpenSSL 3 (libcrypto-3-x64.dll and libssl-3-x64.dll). On a PC with Git for
// Windows in PATH, QEMU found Git's copies and worked; on every other PC it stopped right away with
// 0xC0000135 (STATUS_DLL_NOT_FOUND) and mini-PCs failed with "QEMU exited".
//
//   node scripts\qemu-deps.js [qemuDir]     adds the missing OpenSSL 3 DLLs, then lists anything still missing

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// MSYS2 mingw64 (msvcrt, like the rest of the QEMU build) OpenSSL 3. Pinned by SHA-256.
const OPENSSL3 = {
  url: 'https://repo.msys2.org/mingw/mingw64/mingw-w64-x86_64-openssl-3.6.5-1-any.pkg.tar.zst',
  sha256: '389d1af21e99223d9e2cd32d4c073131b276da85be7636bd8d23571f6938864f',
  files: {
    'mingw64/bin/libcrypto-3-x64.dll': 'libcrypto-3-x64.dll',
    'mingw64/bin/libssl-3-x64.dll': 'libssl-3-x64.dll',
    'mingw64/share/licenses/openssl/LICENSE': 'LICENSE.openssl-3.txt',
  },
};

/** Names of the DLLs a PE file (exe/dll) imports, including delay-loaded ones. [] for non-PE files. */
function peImports(file) {
  const b = fs.readFileSync(file);
  if (b.length < 0x40 || b.readUInt16LE(0) !== 0x5a4d) return [];
  const pe = b.readUInt32LE(0x3c);
  if (pe + 24 > b.length || b.readUInt32LE(pe) !== 0x4550) return [];
  const sections = b.readUInt16LE(pe + 6);
  const opt = pe + 24;
  const dirs = opt + (b.readUInt16LE(opt) === 0x20b ? 112 : 96);
  const table = opt + b.readUInt16LE(pe + 20);
  const secs = [];
  for (let i = 0; i < sections; i++) {
    const s = table + i * 40;
    secs.push({ va: b.readUInt32LE(s + 12), size: Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16)), raw: b.readUInt32LE(s + 20) });
  }
  const at = (rva) => {
    const s = secs.find((x) => rva >= x.va && rva < x.va + x.size);
    return s ? rva - s.va + s.raw : -1;
  };
  const cstr = (o) => {
    let e = o;
    while (e < b.length && b[e]) e++;
    return b.toString('latin1', o, e);
  };
  const names = [];
  const walk = (dirIndex, entrySize, nameOffset) => {
    const rva = b.readUInt32LE(dirs + dirIndex * 8);
    if (!rva) return;
    for (let d = at(rva); d >= 0 && d + entrySize <= b.length; d += entrySize) {
      const nameRva = b.readUInt32LE(d + nameOffset);
      if (!nameRva) break;
      const o = at(nameRva);
      if (o >= 0) names.push(cstr(o));
    }
  };
  walk(1, 20, 12); // import directory
  walk(13, 32, 4); // delay-load import directory
  return names;
}

/**
 * DLLs that programs in `dir` import but that Windows will not find: not in the folder itself, not in
 * System32 and not an API set. Returns [{ dll, neededBy: [file names] }].
 */
function missingDlls(dir, { system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') } = {}) {
  const here = new Set(fs.readdirSync(dir).map((n) => n.toLowerCase()));
  const missing = new Map();
  for (const name of fs.readdirSync(dir)) {
    if (!/\.(exe|dll)$/i.test(name)) continue;
    for (const dll of peImports(path.join(dir, name))) {
      const low = dll.toLowerCase();
      if (here.has(low) || /^(api|ext)-ms-/.test(low) || fs.existsSync(path.join(system32, dll))) continue;
      if (!missing.has(low)) missing.set(low, { dll, neededBy: [] });
      missing.get(low).neededBy.push(name);
    }
  }
  return [...missing.values()];
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Adds the OpenSSL 3 DLLs to qemuDir when they are missing. Returns the names it added. */
function ensureOpenSsl3(qemuDir, { log = console.log } = {}) {
  const need = Object.entries(OPENSSL3.files).filter(([, to]) => !fs.existsSync(path.join(qemuDir, to)));
  if (!need.length) return [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-openssl3-'));
  try {
    const pkg = path.join(tmp, 'openssl.pkg.tar.zst');
    log(`  downloading OpenSSL 3 for QEMU (${path.basename(OPENSSL3.url)})`);
    const dl = spawnSync('curl.exe', ['-s', '-L', '--fail', '--max-time', '600', '-o', pkg, OPENSSL3.url], { stdio: 'inherit' });
    if (dl.status !== 0 || !fs.existsSync(pkg)) throw new Error(`could not download ${OPENSSL3.url}`);
    const got = sha256(pkg);
    if (got !== OPENSSL3.sha256) throw new Error(`OpenSSL 3 package has the wrong SHA-256 (${got})`);
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const x = spawnSync(tar, ['-xf', pkg, '-C', tmp, ...need.map(([from]) => from)], { stdio: 'inherit' });
    if (x.status !== 0) throw new Error('could not unpack the OpenSSL 3 package (tar failed)');
    for (const [from, to] of need) fs.copyFileSync(path.join(tmp, ...from.split('/')), path.join(qemuDir, to));
    return need.map(([, to]) => to);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Runs `qemu-system-x86_64.exe --version` with only Windows' own folders in PATH, like on a normal PC.
 * Windows loads every DLL before the program starts, so this fails (0xC0000135) when one is missing.
 */
function cleanPathCheck(qemuDir) {
  const win = process.env.SystemRoot || 'C:\\Windows';
  const env = { ...process.env, PATH: `${path.join(win, 'System32')};${win}` };
  for (const k of Object.keys(env)) if (k !== 'PATH' && k.toUpperCase() === 'PATH') delete env[k];
  // The virus scanner reads every new file at the first start, which can take more than a minute.
  const r = spawnSync(path.join(qemuDir, 'qemu-system-x86_64.exe'), ['--version'], { env, windowsHide: true, encoding: 'utf8', timeout: 300_000 });
  return { ok: r.status === 0, code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

module.exports = { OPENSSL3, peImports, missingDlls, ensureOpenSsl3, cleanPathCheck };

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || path.join(process.env.LOCALAPPDATA || '', 'FastCompute', 'vendor', 'qemu'));
  try {
    const added = ensureOpenSsl3(dir);
    console.log(added.length ? `added: ${added.join(', ')}` : 'OpenSSL 3 DLLs already there');
    const missing = missingDlls(dir);
    for (const m of missing) console.log(`MISSING ${m.dll} (needed by ${m.neededBy.join(', ')})`);
    const check = cleanPathCheck(dir);
    console.log(check.ok ? `clean PATH start: OK (${check.out.split(/\r?\n/)[0]})` : `clean PATH start FAILED (exit ${check.code})`);
    process.exit(missing.length || !check.ok ? 1 : 0);
  } catch (e) {
    console.error(`FAILED: ${e.message}`);
    process.exit(1);
  }
}
