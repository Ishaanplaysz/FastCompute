'use strict';
// The installer build's tamper lock (see app/guard/check.js): makes resources\app.asar (the start file, the lock and the
// list of every shipped file) and writes into FastCompute.exe the hash Electron checks app.asar against, plus the
// Electron fuses that make it check (and ignore NODE_OPTIONS and --inspect).
// Its two tools (@electron/asar, resedit) are pinned in scripts/build-tools/package-lock.json and installed once into
// %LOCALAPPDATA%\FastCompute\build-tools, apart from the app's own packages (they are never shipped).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(__dirname, 'build-tools');
const DIR = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'build-tools');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Electron's fuse wire (https://github.com/electron/fuses): a sentinel, a version byte (1), the wire length, then one
// byte per fuse: '0' off, '1' on.
const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
const FUSES = {
  RunAsNode: 0, // stays on: the `fc` command (fc.cmd) runs bin/fc.js with FastCompute.exe as Node
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
  LoadBrowserProcessSpecificV8Snapshot: 6,
  GrantFileProtocolExtraPrivileges: 7,
  WasmTrapHandlers: 8,
};
const LOCK_FUSES = {
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
};

/** require() for the build tools, installing them first when they are missing or the lock file changed. */
function tools() {
  const stamp = sha256(Buffer.concat(['package.json', 'package-lock.json'].map((f) => fs.readFileSync(path.join(SRC, f)))));
  const stampFile = path.join(DIR, '.fc-stamp');
  const ok = fs.existsSync(path.join(DIR, 'node_modules')) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp;
  if (!ok) {
    fs.mkdirSync(DIR, { recursive: true });
    for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(SRC, f), path.join(DIR, f));
    fs.copyFileSync(path.join(ROOT, '.npmrc'), path.join(DIR, '.npmrc'));
    const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: DIR, stdio: 'inherit', shell: true });
    if (r.status !== 0) throw new Error('could not install the build tools (npm ci failed)');
    fs.writeFileSync(stampFile, stamp);
  }
  return createRequire(path.join(DIR, 'package.json'));
}

/** The fuse wire of an Electron program: { at, wire } (at = offset of the first fuse byte). */
function fuseWire(buf) {
  const first = buf.indexOf(FUSE_SENTINEL);
  if (first < 0 || buf.indexOf(FUSE_SENTINEL, first + 1) >= 0) throw new Error('the Electron fuse wire was not found exactly once');
  const p = first + FUSE_SENTINEL.length;
  if (buf[p] !== 1) throw new Error(`unknown Electron fuse wire version ${buf[p]}`);
  const length = buf[p + 1];
  return { at: p + 2, wire: buf.subarray(p + 2, p + 2 + length).toString('latin1') };
}

/** Sets fuses (by name) in a program's bytes. Returns the wire before and after. */
function setFuses(buf, wanted) {
  const { at, wire } = fuseWire(buf);
  for (const [name, on] of Object.entries(wanted)) {
    const i = FUSES[name];
    if (i === undefined || i >= wire.length) throw new Error(`this Electron has no fuse ${name}`);
    if (!'01'.includes(wire[i])) throw new Error(`fuse ${name} can't be set (it is "${wire[i]}")`);
    buf[at + i] = on ? 0x31 : 0x30;
  }
  return { before: wire, after: fuseWire(buf).wire };
}

/** The fuses of a program file by name: { RunAsNode: true, ... }. */
function readFuses(file) {
  const { wire } = fuseWire(fs.readFileSync(file));
  return Object.fromEntries(Object.entries(FUSES).filter(([, i]) => i < wire.length).map(([name, i]) => [name, wire[i] === '1']));
}

/**
 * Makes resources\app.asar from the files in srcDir and locks FastCompute.exe to it: the hash of the asar's header
 * goes into the program as the resource Electron reads (type INTEGRITY, name ELECTRONASAR) and the fuses are flipped.
 * exe must be a fresh copy of electron.exe (this is done once per build).
 */
async function lockApp({ exe, srcDir, asarFile }) {
  const req = tools();
  const asar = req('@electron/asar');
  const { NtExecutable, NtExecutableResource, Resource } = req('resedit');
  fs.rmSync(asarFile, { force: true });
  await asar.createPackage(srcDir, asarFile);
  const { headerString } = asar.getRawHeader(asarFile);
  if (!headerString.includes('"integrity"')) throw new Error('app.asar has no integrity hashes (wrong @electron/asar?)');
  const hash = sha256(Buffer.from(headerString, 'utf8'));

  const ntexe = NtExecutable.from(fs.readFileSync(exe));
  const res = NtExecutableResource.from(ntexe);
  if (res.entries.some((e) => String(e.type).toUpperCase() === 'INTEGRITY')) {
    throw new Error(`${exe} already has an ASAR integrity entry: it must be a fresh copy of electron.exe`);
  }
  const versionInfo = Resource.VersionInfo.fromEntries(res.entries);
  if (versionInfo.length !== 1) throw new Error(`${exe}: no single version info resource`);
  const lang = versionInfo[0].getAllLanguagesForStringValues()[0];
  const bin = Buffer.from(JSON.stringify([{ file: 'resources\\app.asar', alg: 'SHA256', value: hash }]), 'utf8');
  res.entries.push({
    type: 'INTEGRITY', id: 'ELECTRONASAR', lang: lang.lang, codepage: lang.codepage,
    bin: bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.length),
  });
  res.outputResource(ntexe);
  const out = Buffer.from(ntexe.generate());
  const fuses = setFuses(out, LOCK_FUSES);
  fs.writeFileSync(exe, out);
  return { hash, fuses };
}

module.exports = { tools, lockApp, readFuses, setFuses, fuseWire, FUSES, LOCK_FUSES };
