'use strict';
// Mini-PCs run with low rights (Windows "low integrity"): QEMU's own file is labelled Low, so Windows starts it at low
// integrity, and only the folder of a mini-PC (or of an image build) is labelled Low as well. If someone ever broke out
// of a mini-PC into QEMU, they could not change, delete or add files outside that folder, change Windows settings or
// touch the host's other programs. (Reading files stays possible at low integrity: the mini-PC itself still has no way
// to the host's files, LAN or internet.) A file QEMU must write somewhere else (a live backup) is labelled Low only
// while it writes it (labelFile). If labelling fails, QEMU's file goes back to normal and everything runs as before
// until FastCompute restarts (logged). FASTCOMPUTE_QEMU_LOWRIGHTS=0 turns it off (QEMU's file is set back to normal).
const { execFile } = require('node:child_process');
const fs = require('node:fs');

// (English names; Windows in other languages shows translated names, so the app itself never reads them.)
const LOW_RE = /Mandatory Label\\Low Mandatory Level/i;
let off = false; // labelling failed once: run as before until FastCompute restarts
let lowKey = null; // QEMU's file (path, size, time) was labelled Low in this run
let normalKey = null; // ... or set back to normal
let queue = Promise.resolve(); // one prepare() at a time, so a failure can't race another start's labelling

// icacls exits with an error code when it can't change something (without /C it stops at the first one). A path that
// does not exist is no error for it ("processed 0 files"), so the callers check that first.
function icacls(args) {
  return new Promise((resolve) => {
    execFile('icacls', args, { windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

/** True when the file or folder has the Low label (tests and checks on English Windows). */
async function isLow(target) {
  const r = await icacls([target]);
  return r.ok && LOW_RE.test(r.out);
}

async function labelFolder(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${dir} is not there`);
  // (OI)(CI): files and folders made inside later get it too; /T: the ones already there (disks of older rentals).
  const r = await icacls([dir, '/setintegritylevel', '(OI)(CI)Low', '/T', '/Q']);
  if (!r.ok) throw new Error(`could not give ${dir} low rights (${r.out.slice(0, 200)})`);
}

/** Sets one file's label: 'Low' (a low-rights QEMU may write it) or 'Medium' (normal). */
async function labelFile(file, level) {
  if (!fs.existsSync(file)) throw new Error(`${file} is not there`);
  const r = await icacls([file, '/setintegritylevel', level, '/Q']);
  if (!r.ok) throw new Error(`could not set ${level} rights on ${file} (${r.out.slice(0, 200)})`);
}

const keyOf = (exe) => {
  const st = fs.statSync(exe);
  return `${exe}:${st.size}:${Math.round(st.mtimeMs)}`;
};

// Low rights are not used: QEMU's file must be normal (an earlier run may have labelled it Low, and a low QEMU could
// not write a folder that was not labelled).
async function ensureNormal(exe, log) {
  try {
    if (normalKey === keyOf(exe)) return;
    await labelFile(exe, 'Medium');
    normalKey = keyOf(exe);
    lowKey = null;
  } catch (e) {
    log(`QEMU's rights could not be set back to normal: ${e.message}`);
  }
}

async function prepareNow({ exe, dirs, log }) {
  if (process.env.FASTCOMPUTE_QEMU_LOWRIGHTS === '0' || off) {
    await ensureNormal(exe, log);
    return false;
  }
  try {
    for (const dir of dirs) await labelFolder(dir);
    const key = keyOf(exe);
    if (lowKey !== key) {
      await labelFile(exe, 'Low');
      lowKey = key;
      normalKey = null;
      log('QEMU runs with low rights (low integrity)');
    }
    return true;
  } catch (e) {
    off = true;
    log(`low rights not used: ${e.message}`);
    await ensureNormal(exe, log);
    return false;
  }
}

/**
 * Before QEMU starts: gives `dirs` (the only places QEMU writes) and then QEMU itself low rights.
 * Returns true when QEMU will run with low rights, false when it runs as before.
 */
function prepare({ exe, dirs = [], log = () => {} }) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const run = queue.then(() => prepareNow({ exe, dirs, log }));
  queue = run.catch(() => {});
  return run;
}

// Tests only.
function reset() {
  off = false;
  lowKey = null;
  normalKey = null;
}

module.exports = { prepare, labelFile, isLow, reset };
