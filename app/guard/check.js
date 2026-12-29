'use strict';
// FastCompute's tamper lock, for the installed app only. In the installer it lives in resources\app.asar together with
// manifest.json (every file the installer puts in, with its size and SHA-256, and the key that signs hotfixes).
// FastCompute.exe checks app.asar itself before it runs anything in it (Electron's ASAR integrity: the expected hash is
// built into FastCompute.exe), so these files can't be changed without breaking the start.
//
// What is checked:
//  - every JavaScript/JSON file the app loads (main process, engine, local hub) at the moment it is loaded: it must be
//    exactly as shipped, or as a signed hotfix for this version has it. Files outside the app can't be loaded at all;
//  - every file a window shows (fc://), the preloads and the GPU and relay windows, before they are used;
//  - after every start (and every 6 hours) in the background: every file of the app, Tor and QEMU, and no extra files.
// Anything changed: FastCompute says so, asks to install it again and closes.
// Not checked (they change by themselves): images\ (mini-PC disks), vendor\downloads\ (the Ubuntu and Alpine images
// hosts download while the app runs), the uninstaller and the icon setup adds, fc-files.txt and FastCompute.exe itself
// (it checks app.asar, and app.asar holds this list, so the list can't hold app.asar or the .exe).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TAMPER_EXIT = 86;
const DOWNLOAD_URL = 'https://github.com/Ishaanplaysz/FastCompute/releases/latest';
// Hotfixes may change these folders inside resources\app (app/main/hotfix-boot.js ALLOWED_ROOTS).
const HOTFIX_ROOTS = ['engine/', 'app/ui/', 'app/shared/', 'support/'];
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const norm = (rel) => rel.replace(/\\/g, '/').toLowerCase();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Not checked: they change by themselves (see the top). rel: forward slashes, any case. */
function isSkipped(rel) {
  const r = norm(rel);
  return r.startsWith('images/') || r.startsWith('vendor/downloads/') || r === 'fastcompute.exe' || r === 'resources/app.asar'
    || r === 'fc-files.txt' || r === 'fastcompute.ico' || /^unins\d+\.(exe|dat|msg)$/.test(r);
}

/** Files Windows, Explorer or an interrupted hotfix copy may leave behind: never a reason to stop. */
function isHarmlessExtra(rel) {
  const name = norm(rel).split('/').pop();
  return name === 'desktop.ini' || name === 'thumbs.db' || name.endsWith('.hotfix-tmp');
}

/**
 * Extra files (not in the list) count as tampering in the program code and in Tor/QEMU, where setup removes old files
 * after an update. Elsewhere (the Electron files next to FastCompute.exe, locales) an update can leave an old file
 * behind, so extra files there are only logged.
 */
function extraCounts(rel) {
  const r = norm(rel);
  return r.startsWith('resources/') || r.startsWith('vendor/');
}

/** Every file under dir (forward-slash paths relative to dir), sorted, without the skipped ones. */
function listFiles(dir, skip = isSkipped) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(rel ? path.join(dir, ...rel.split('/')) : dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (!skip(r)) out.push(r);
    }
  };
  walk('');
  return out.sort();
}

/** The manifest's file list for an installer folder: { 'resources/app/engine/engine.js': [size, sha256], ... }. */
function hashTree(dir, skip = isSkipped) {
  const files = {};
  for (const rel of listFiles(dir, skip)) {
    const bytes = fs.readFileSync(path.join(dir, ...rel.split('/')));
    files[rel] = [bytes.length, sha256(bytes)];
  }
  return files;
}

// Only the sealed build selects GPU-PV. Template availability is local to the
// host, not part of starting the app or verifying its installed files.
function gpuPvBuild({ candidate, gpuPvRelease }) {
  if (candidate && gpuPvRelease) throw new Error('Conflicting GPU-PV build identities.');
  const build = candidate || gpuPvRelease;
  return build?.gpuPv ? build : null;
}

// A hotfix file path ("engine/vm/x.js") as hotfix-boot.js accepts it, or null.
function safeHotfixPath(p) {
  if (typeof p !== 'string' || p.length < 3 || p.length > 200) return null;
  const parts = p.split('/');
  if (parts.some((s) => !SEGMENT_RE.test(s) || /^\.+$/.test(s) || /\.$/.test(s))) return null;
  if (parts.some((s) => /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))) return null;
  return HOTFIX_ROOTS.some((root) => p.startsWith(root) && p.length > root.length) ? p : null;
}

/**
 * The files of the signed hotfixes for this version (hotfix\signed\<n>\hotfix.json + hotfix.json.sig, kept by
 * hotfix-boot.js when it puts a hotfix in): Map of normalized install path -> [{ size, sha256 }]. A hotfix whose
 * signature or version is wrong adds nothing.
 */
function readSignedHotfixes(dataDir, version, keyPem, log = () => {}) {
  const out = new Map();
  const dir = path.join(dataDir, 'signed');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d{1,4}$/.test(n));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const bytes = fs.readFileSync(path.join(dir, n, 'hotfix.json'));
      const sig = Buffer.from(fs.readFileSync(path.join(dir, n, 'hotfix.json.sig'), 'utf8').trim(), 'base64');
      if (!sig.length || !crypto.verify('sha256', bytes, keyPem, sig)) {
        log(`tamper lock: hotfix ${n}: its signature is wrong, so it is not used`);
        continue;
      }
      const json = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
      if (!json || json.version !== version || !Array.isArray(json.files)) continue;
      for (const f of json.files) {
        const p = f && safeHotfixPath(f.path);
        const hash = String(f && f.sha256).toLowerCase();
        if (!p || !Number.isInteger(f.size) || !SHA256_RE.test(hash)) continue;
        const key = norm(`resources/app/${p}`);
        if (!out.has(key)) out.set(key, []);
        out.get(key).push({ size: f.size, sha256: hash });
      }
    } catch {
      // a half-written or unreadable hotfix adds nothing
    }
  }
  return out;
}

/**
 * The tamper lock for one installed app.
 *   installDir  the folder of FastCompute.exe
 *   manifest    { version, key, files } (manifest.json)
 *   dataDir     %LOCALAPPDATA%\FastCompute\hotfix (where the signed hotfixes are kept)
 */
function createGuard({ installDir, manifest, dataDir, log = () => {} }) {
  const base = new Map();
  for (const [rel, [size, hash]] of Object.entries(manifest.files || {})) base.set(norm(rel), { rel, size, sha256: hash });
  const appDir = path.join(installDir, 'resources', 'app');
  const asarFile = path.join(installDir, 'resources', 'app.asar');
  const signedDir = path.join(dataDir, 'signed');
  let hotfixes = null;
  let hotfixesStamp = null;

  const relOf = (file) => {
    const rel = path.relative(installDir, path.resolve(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.replace(/\\/g, '/');
  };
  const inside = (file, dir) => {
    const a = path.resolve(file).toLowerCase();
    const d = path.resolve(dir).toLowerCase();
    return a === d || a.startsWith(d + path.sep);
  };
  // The signed hotfixes, read again whenever one was added or changed (a hotfix put in at this start is found at once).
  const stamp = () => {
    try {
      return fs.readdirSync(signedDir).sort().map((n) => {
        try {
          const s = fs.statSync(path.join(signedDir, n, 'hotfix.json'));
          return `${n}:${s.size}:${s.mtimeMs}`;
        } catch {
          return n;
        }
      }).join('|');
    } catch {
      return '';
    }
  };
  const signed = () => {
    const now = stamp();
    if (!hotfixes || now !== hotfixesStamp) {
      hotfixes = readSignedHotfixes(dataDir, manifest.version, manifest.key, log);
      hotfixesStamp = now;
    }
    return hotfixes;
  };
  const known = (key) => base.has(key) || signed().has(key);

  /** Is this exactly a shipped (or signed hotfix) version of the file? { ok, rel, why } */
  function verify(file, bytes) {
    const rel = relOf(file);
    if (!rel) return { ok: false, rel: String(file), why: 'it is not part of FastCompute' };
    const key = norm(rel);
    const want = base.get(key);
    const hash = sha256(bytes);
    if (want && want.size === bytes.length && want.sha256 === hash) return { ok: true, rel };
    const alt = signed().get(key);
    if (alt && alt.some((a) => a.size === bytes.length && a.sha256 === hash)) return { ok: true, rel };
    return { ok: false, rel, why: want || alt ? 'it was changed' : 'it is not part of FastCompute' };
  }

  function verifyFile(file) {
    let bytes;
    try {
      bytes = fs.readFileSync(file);
    } catch {
      return { ok: false, rel: relOf(file) || String(file), why: 'it is missing' };
    }
    return verify(file, bytes);
  }

  /**
   * Checks every file of the app as Node loads it (in this process; the engine and the local hub start through
   * child.js, which does the same). Files outside the app can't be loaded: as if they were not there.
   */
  function installHook(onTamper) {
    const Module = require('node:module');
    const { fileURLToPath } = require('node:url');
    Module.registerHooks({
      load(url, context, nextLoad) {
        if (!url.startsWith('file:')) return nextLoad(url, context);
        const file = fileURLToPath(url);
        if (inside(file, asarFile)) return nextLoad(url, context);
        if (!inside(file, appDir)) {
          throw Object.assign(new Error(`Cannot find module '${file}' (FastCompute only loads its own files)`), { code: 'MODULE_NOT_FOUND' });
        }
        const r = nextLoad(url, context);
        let raw = null;
        try {
          raw = fs.readFileSync(file);
        } catch {
          // missing now: refused below
        }
        let v = raw ? verify(file, raw) : { ok: false, rel: relOf(file), why: 'it is missing' };
        // What Node is about to run must be the file that was just checked (Node read it itself, a moment before).
        if (v.ok && r.source != null) {
          const same = typeof r.source === 'string' ? r.source === raw.toString('utf8') : Buffer.from(r.source).equals(raw);
          if (!same) v = { ok: false, rel: v.rel, why: 'it changed while it was loaded' };
        }
        if (!v.ok) {
          onTamper([v]);
          throw Object.assign(new Error(`FastCompute's file ${v.rel} ${v.why}.`), { code: 'FASTCOMPUTE_TAMPERED' });
        }
        return r;
      },
    });
  }

  function extra(rel, problems) {
    if (isHarmlessExtra(rel)) return;
    if (extraCounts(rel)) problems.push({ rel, why: 'it is not part of FastCompute' });
    else log(`tamper lock: an extra file ${rel} (left by an update?) is not checked`);
  }

  /** Every file of the install against the list, at once (the self-test). Returns the problems ([] = all fine). */
  function checkAllSync() {
    const problems = [];
    const seen = new Set();
    for (const rel of listFiles(installDir)) {
      const key = norm(rel);
      seen.add(key);
      if (!known(key)) extra(rel, problems);
      else {
        const v = verifyFile(path.join(installDir, ...rel.split('/')));
        if (!v.ok) problems.push(v);
      }
    }
    for (const [key, f] of base) if (!seen.has(key)) problems.push({ rel: f.rel, why: 'it is missing' });
    return problems;
  }

  /** The same in the background: one file at a time, so the app stays quick. */
  async function checkAll() {
    const problems = [];
    const seen = new Set();
    for (const rel of listFiles(installDir)) {
      const key = norm(rel);
      seen.add(key);
      if (!known(key)) extra(rel, problems);
      else {
        const file = path.join(installDir, ...rel.split('/'));
        let v;
        try {
          v = verify(file, await fs.promises.readFile(file));
        } catch {
          v = { ok: false, rel, why: 'it is missing' };
        }
        if (!v.ok) problems.push(v);
      }
      await new Promise((r) => setImmediate(r));
    }
    for (const [key, f] of base) if (!seen.has(key)) problems.push({ rel: f.rel, why: 'it is missing' });
    return problems;
  }

  return { appDir, asarFile, installDir, verify, verifyFile, installHook, checkAllSync, checkAll, relOf, inside };
}

/** One line for the log: "resources/app/engine/engine.js: it was changed; ...". */
const describe = (problems) => problems.map((p) => `${p.rel}: ${p.why}`).join('; ');

// Switches that would let someone change the app while it runs (DevTools, V8 flags, Node's inspector).
const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'inspect', 'inspect-brk',
  'inspect-port', 'debug', 'debug-brk', 'js-flags'];
// Chromium on Windows takes a switch after "--", "-" or "/", in any case, with spaces around it trimmed
// (base/command_line.cc), so "-remote-debugging-port=9222" and "/JS-FLAGS=..." count too.
const DEBUG_SWITCH_RE = new RegExp(`^(?:--|-|/)(${DEBUG_SWITCHES.join('|')})(?:=|$)`, 'i');

/**
 * The first debugging switch FastCompute was started with ("--remote-debugging-port"), or null. argv: the arguments
 * after the program; hasSwitch: Electron's app.commandLine.hasSwitch (Chromium's own reading of the command line).
 */
function debugSwitch(argv, hasSwitch = () => false) {
  for (const a of argv) {
    const m = DEBUG_SWITCH_RE.exec(String(a).replace(/^[\s\u0085]+|[\s\u0085]+$/g, ''));
    if (m) return `--${m[1].toLowerCase()}`;
  }
  const name = DEBUG_SWITCHES.find((n) => hasSwitch(n));
  return name ? `--${name}` : null;
}

module.exports = {
  TAMPER_EXIT, DOWNLOAD_URL, HOTFIX_ROOTS, createGuard, hashTree, listFiles, isSkipped, isHarmlessExtra, extraCounts,
  readSignedHotfixes, safeHotfixPath, describe, sha256, debugSwitch, DEBUG_SWITCHES, gpuPvBuild,
};
