'use strict';
// Hotfixes: an important fix for THIS version, only the changed files (no new installer). engine/hotfix.js downloads
// and checks them; this file puts them in place at the very start of the app, before any file they change is loaded,
// and takes them back out if FastCompute does not start properly with them. This file and app/main/boot.js are never
// changed by a hotfix (they are what undoes a bad one), so they load nothing from engine/ or app/ui.
//
// <dataDir> (%LOCALAPPDATA%\FastCompute\hotfix):
//   staged\<n>\files\<path>    the files of hotfix <n>, downloaded and checked by the engine
//   staged\<n>\manifest.json   written last by the engine: { version, number, critical, notes, files: [{ path, size, sha256 }] }
//   staged\<n>\hotfix.json(.sig)  the signed list as it was on the release
//   signed\<n>\hotfix.json(.sig)  the same, kept while the hotfix is in use: the installed app's tamper lock
//                              (app/guard/check.js) only accepts hotfix files a signed list names
//   backup\<n>\files\<path>    the app's files as they were before hotfix <n>
//   backup\<n>\list.json       { replaced: [paths], added: [paths] }
//   state.json                 { version, current, trial, failed, event } (written only here, in the main process)
//     current: null | { number, notes, at, files }  the hotfix in use; files: [{ path, size, sha256, mtimeMs }] as put
//                                                   in (when the setup of the same version puts its own files back,
//                                                   they no longer match: the hotfix is not in use any more)
//     trial:   null | { number, boots, copied, prev } a hotfix that has not yet shown that it works
//     failed:  [numbers]                            hotfixes that were taken back out (never put in again)
//     event:   null | { kind: 'applied'|'rolled-back', number, notes, at, reason? }   for the "Important notice"
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The only folders (inside the app folder) a hotfix may change. Never app/main (start-up and undo), vendor (the
// mini-PC program), images or package.json (the version).
const ALLOWED_ROOTS = Object.freeze(['engine/', 'app/ui/', 'app/shared/', 'support/']);
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const MAX_FILES = 50;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// Starts in a row without FastCompute saying it works: at the third one the hotfix is taken back out.
const MAX_BOOTS = 3;

/** A hotfix file path as "engine/vm/x.js", or null if it is not a plain path inside the allowed folders. */
function safeHotfixPath(p) {
  if (typeof p !== 'string' || p.length < 3 || p.length > 200) return null;
  const parts = p.split('/');
  if (parts.some((s) => !SEGMENT_RE.test(s) || /^\.+$/.test(s) || /\.$/.test(s))) return null;
  // Windows: no reserved device names (CON, NUL, COM1 ...), with or without an extension.
  if (parts.some((s) => /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))) return null;
  return ALLOWED_ROOTS.some((root) => p.startsWith(root) && p.length > root.length) ? p : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const rm = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const inside = (dir, rel) => path.join(dir, ...rel.split('/'));

// Copies a file in so that the target is always either the old or the whole new file.
function copyIn(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.hotfix-tmp`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

/** The checked file list of a staged hotfix for this version, or null (with why) if anything is off. */
function checkStaged(dir, appVersion, number) {
  const man = readJson(path.join(dir, 'manifest.json'));
  if (!man || typeof man !== 'object') return { why: 'no manifest' };
  if (man.version !== appVersion || man.number !== number) return { why: `it is for V${man.version} hotfix ${man.number}` };
  if (!Array.isArray(man.files) || !man.files.length || man.files.length > MAX_FILES) return { why: 'bad file list' };
  const files = [];
  const seen = new Set();
  for (const f of man.files) {
    const p = f && safeHotfixPath(f.path);
    if (!p || seen.has(p.toLowerCase())) return { why: `bad path ${f && f.path}` };
    seen.add(p.toLowerCase());
    if (!Number.isInteger(f.size) || f.size < 0 || f.size > MAX_FILE_BYTES || !SHA256_RE.test(String(f.sha256))) return { why: `bad entry for ${p}` };
    const file = inside(path.join(dir, 'files'), p);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return { why: `${p} is missing` };
    }
    if (st.size !== f.size || sha256(file) !== String(f.sha256).toLowerCase()) return { why: `${p} does not match` };
    files.push({ path: p, file, size: f.size, sha256: String(f.sha256).toLowerCase() });
  }
  // The signed hotfix.json and its signature (engine/hotfix.js keeps them): the installed app's tamper lock only accepts
  // hotfix files that a signed list names (app/guard/check.js), so without them the hotfix can't be put in there.
  const signed = ['hotfix.json', 'hotfix.json.sig'].map((n) => path.join(dir, n));
  const hasSigned = signed.every((f) => fs.existsSync(f));
  if (!hasSigned && globalThis.__fcGuard) return { why: 'the signed list is missing' };
  return { files, notes: typeof man.notes === 'string' ? man.notes.slice(0, 4000) : '', signed: hasSigned ? signed : null };
}

/**
 * The hotfix side of the app's start. enabled is false outside the installed app (a dev copy never changes its own
 * code). All methods are synchronous: they run before the app has loaded anything.
 */
function createHotfixBoot({ appDir, dataDir, appVersion, enabled = true, log = null }) {
  const lines = [];
  const say = (m) => {
    if (log) {
      try {
        log(m);
        return;
      } catch {
        // a logger problem must not stop the start
      }
    }
    lines.push(m);
  };
  const stateFile = path.join(dataDir, 'state.json');
  const fresh = () => ({ version: appVersion, current: null, trial: null, failed: [], event: null });
  let st = fresh();

  const save = () => {
    try {
      writeJson(stateFile, st);
    } catch (e) {
      say(`hotfix: can't save the state: ${e.message}`);
    }
  };
  const nums = (dir) => {
    try {
      return fs.readdirSync(dir).filter((n) => /^\d{1,4}$/.test(n)).map(Number);
    } catch {
      return [];
    }
  };

  // Puts the backed-up files of hotfix <number> back and removes the files it added.
  function restore(number) {
    const dir = path.join(dataDir, 'backup', String(number));
    const list = readJson(path.join(dir, 'list.json'));
    if (!list) {
      say(`hotfix ${number}: there is no backup to go back to`);
      return false;
    }
    let ok = true;
    for (const p of Array.isArray(list.replaced) ? list.replaced : []) {
      if (!safeHotfixPath(p)) continue;
      try {
        copyIn(inside(path.join(dir, 'files'), p), inside(appDir, p));
      } catch (e) {
        ok = false;
        say(`hotfix ${number}: could not put ${p} back: ${e.message}`);
      }
    }
    for (const p of Array.isArray(list.added) ? list.added : []) {
      if (!safeHotfixPath(p)) continue;
      try {
        fs.rmSync(inside(appDir, p), { force: true });
      } catch (e) {
        ok = false;
        say(`hotfix ${number}: could not remove ${p}: ${e.message}`);
      }
    }
    return ok;
  }

  // True when a file of the hotfix in use is not in the app as it was put in: the setup of the same version was run
  // again and put its own files back. A file with only a new time (same content) still counts as there.
  function filesGone(cur) {
    if (!cur || !Array.isArray(cur.files)) return false;
    let retimed = false;
    for (const f of cur.files) {
      const p = f && safeHotfixPath(f.path);
      if (!p) continue;
      const target = inside(appDir, p);
      let s;
      try {
        s = fs.statSync(target);
        if (s.size !== f.size) return true;
        if (s.mtimeMs === f.mtimeMs) continue;
        if (sha256(target) !== f.sha256) return true;
      } catch {
        return true;
      }
      f.mtimeMs = s.mtimeMs;
      retimed = true;
    }
    if (retimed) save();
    return false;
  }

  /** Takes the hotfix on trial back out. failed: never put it in again (false: it was only half put in). */
  function rollback(reason, { failed = true } = {}) {
    const t = st.trial;
    if (!t) return false;
    const ok = restore(t.number);
    const notes = st.current && st.current.number === t.number ? st.current.notes : '';
    st.current = t.prev || null;
    st.trial = null;
    if (failed) {
      if (!st.failed.includes(t.number)) st.failed.push(t.number);
      st.event = { kind: 'rolled-back', number: t.number, notes, at: new Date().toISOString(), reason: String(reason || '') };
    }
    save();
    rm(path.join(dataDir, 'backup', String(t.number)));
    say(`hotfix ${t.number}: ${failed ? 'taken back out' : 'only half put in, so it was undone'} (${reason}); `
      + `FastCompute is ${st.current ? `on hotfix ${st.current.number}` : 'as it was installed'} again${ok ? '' : ', but some files could not be put back'}`);
    return true;
  }

  function apply(number) {
    const staged = path.join(dataDir, 'staged', String(number));
    const checked = checkStaged(staged, appVersion, number);
    if (!checked.files) {
      say(`hotfix ${number}: not put in (${checked.why}); it is downloaded again`);
      rm(staged);
      return false;
    }
    // The signed list goes first (kept while the hotfix is in use): the tamper lock reads it when the files load.
    if (checked.signed) {
      try {
        for (const f of checked.signed) copyIn(f, path.join(dataDir, 'signed', String(number), path.basename(f)));
      } catch (e) {
        say(`hotfix ${number}: not put in (its signed list could not be kept: ${e.message})`);
        return false;
      }
    }
    // First the backup (the files as they are now), then the trial is written down, and only then the new files are
    // copied in: whatever stops this half way, the next start can go back.
    const backup = path.join(dataDir, 'backup', String(number));
    rm(backup);
    const list = { replaced: [], added: [] };
    for (const f of checked.files) {
      const target = inside(appDir, f.path);
      if (fs.existsSync(target)) {
        copyIn(target, inside(path.join(backup, 'files'), f.path));
        list.replaced.push(f.path);
      } else list.added.push(f.path);
    }
    writeJson(path.join(backup, 'list.json'), list);
    const notes = checked.notes;
    st.trial = { number, boots: 1, copied: false, prev: st.current };
    st.current = { number, notes, at: new Date().toISOString() };
    save();
    try {
      for (const f of checked.files) copyIn(f.file, inside(appDir, f.path));
      st.current.files = checked.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, mtimeMs: fs.statSync(inside(appDir, f.path)).mtimeMs }));
    } catch (e) {
      rollback(`a file could not be copied in: ${e.message}`, { failed: false });
      return false;
    }
    st.trial.copied = true;
    st.event = { kind: 'applied', number, notes, at: st.current.at };
    save();
    rm(staged);
    say(`hotfix ${number}: put in (${list.replaced.length} files changed, ${list.added.length} added); it is on trial until FastCompute has run fine for 15 seconds`);
    return true;
  }

  return {
    /** Runs once, first thing at the start of the app. */
    atStart() {
      if (!enabled) return this.status();
      try {
        const saved = readJson(stateFile);
        if (saved && saved.version === appVersion) {
          st = { ...fresh(), ...saved, failed: Array.isArray(saved.failed) ? saved.failed.filter(Number.isInteger) : [] };
        } else if (saved) {
          // A new version was installed: the hotfixes (and backups) of the old one are done with.
          say(`hotfix: FastCompute is V${appVersion} now, so the hotfixes for V${saved.version} are done with`);
          rm(path.join(dataDir, 'staged'));
          rm(path.join(dataDir, 'backup'));
          rm(path.join(dataDir, 'signed'));
          save();
        }
        if (st.current && !(st.trial && !st.trial.copied) && filesGone(st.current)) {
          say(`hotfix ${st.current.number}: its files are not in FastCompute any more (it was installed again), so it is downloaded again`);
          st.current = null;
          st.trial = null;
          st.event = null;
          rm(path.join(dataDir, 'backup'));
          save();
        }
        if (st.trial && !st.trial.copied) rollback('the last start stopped while it was put in', { failed: false });
        if (st.trial) {
          st.trial.boots += 1;
          if (st.trial.boots >= MAX_BOOTS) rollback(`FastCompute did not start properly ${st.trial.boots - 1} times with it`);
          else save();
        }
        // A downloaded hotfix waiting: put it in now, while nothing of the app is loaded (never on top of one on trial).
        if (!st.trial) {
          const have = st.current ? st.current.number : 0;
          const candidates = nums(path.join(dataDir, 'staged'))
            .filter((n) => n > have && !st.failed.includes(n) && fs.existsSync(path.join(dataDir, 'staged', String(n), 'manifest.json')))
            .sort((a, b) => b - a);
          if (candidates.length) apply(candidates[0]);
        }
        // Old downloads that will never be used.
        const keep = st.current ? st.current.number : 0;
        for (const n of nums(path.join(dataDir, 'staged'))) if (n <= keep || st.failed.includes(n)) rm(path.join(dataDir, 'staged', String(n)));
      } catch (e) {
        say(`hotfix: start check failed: ${e.message}`);
      }
      return this.status();
    },

    status() {
      return {
        enabled,
        current: st.current ? { number: st.current.number, notes: st.current.notes || '' } : null,
        trial: st.trial && st.trial.copied ? { number: st.trial.number, boots: st.trial.boots } : null,
      };
    },

    /** FastCompute has run fine with the hotfix on trial: keep it. */
    markOk() {
      if (!enabled || !st.trial) return false;
      const n = st.trial.number;
      st.trial = null;
      save();
      rm(path.join(dataDir, 'backup', String(n)));
      say(`hotfix ${n}: FastCompute runs fine with it, so it stays`);
      return true;
    },

    /**
     * FastCompute was closed normally (Quit, or Windows shutting down) while a hotfix was on trial and nothing went
     * wrong: this start does not count as one that failed. Only crashes, Task Manager and power cuts count.
     */
    cleanExit() {
      if (!enabled || !st.trial || !st.trial.copied) return false;
      st.trial.boots = Math.max(0, st.trial.boots - 1);
      save();
      say(`hotfix ${st.trial.number}: FastCompute was closed normally, so this start does not count`);
      return true;
    },

    /** Where lines go from now on (main.js's log); the ones from the start come out first. */
    setLog(fn) {
      if (typeof fn !== 'function') return;
      for (const m of lines.splice(0)) {
        try {
          fn(m);
        } catch {
          // ignore
        }
      }
      log = fn;
    },
    rollback: (reason) => (enabled ? rollback(reason) : false),
    takeLog: () => lines.splice(0),
  };
}

// The app's one instance (app/main/boot.js makes it; app/main/main.js uses it). Without boot.js: hotfixes are off.
let instance = null;
function init(opts) {
  instance = createHotfixBoot(opts);
  return instance;
}
function get() {
  return instance || createHotfixBoot({ appDir: '.', dataDir: '.', appVersion: '0', enabled: false });
}

module.exports = { ALLOWED_ROOTS, MAX_BOOTS, MAX_FILES, MAX_FILE_BYTES, safeHotfixPath, createHotfixBoot, init, get };
