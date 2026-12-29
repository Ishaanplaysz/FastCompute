'use strict';
// Mini-PCs run with low rights (Windows "low integrity"): QEMU's own file is labelled Low, so Windows starts it at low
// integrity, and only the folder of a mini-PC (or of an image build) is labelled Low as well. If someone ever broke out
// of a mini-PC into QEMU, they could not change, delete or add files outside that folder, change Windows settings or
// touch the host's other programs. (Reading files stays possible at low integrity; the second lock, engine/vm/jail.js,
// stops that too: there QEMU can only open its own mini-PC's files.) A file QEMU must write somewhere else (a live
// backup) is labelled Low only while it writes it (labelFile).
// It never falls back to normal rights (it did until 16 Dec 2026: one failed label switched low rights off for every
// mini-PC). When a label can't be set, or QEMU's file is not the one FastCompute shipped, that QEMU does not start: the
// host and the renter see a short reason (LOWRIGHTS_FAILED, QEMU_CHANGED), this PC's log has the details.
// - Low-rights code can write the folders QEMU writes, so they are never relabelled with icacls /T (planted files could
//   make that fail): a folder gets its own label once, while it has none (a new mini-PC folder, before anything is in
//   it), everything made in it later gets the label from it, and before every start only its own label is checked. The
//   disks QEMU writes are labelled one by one. Links are refused, and icacls never follows one (/L).
// - QEMU's own file is labelled Low, so low-rights code could also rewrite QEMU while none runs: before every start, and
//   again once it runs, it must be the file FastCompute shipped (checkQemu: the tamper lock's list, app/guard/check.js).
// A dev copy (no resources\app.asar): QEMU's file is not checked (logged), and FASTCOMPUTE_QEMU_LOWRIGHTS=0 turns low
// rights off (QEMU's file is set back to normal). The installed app ignores that switch.
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// What the host and the renter see (the details are in this PC's log).
const LOWRIGHTS_FAILED = 'This PC could not lock the mini-PC away from its files, so it did not start. Restarting FastCompute may help, or pick another PC.';
const QEMU_CHANGED = 'The mini-PC program on this PC was changed, so it did not start. Installing FastCompute again fixes it, or pick another PC.';
const LOWRIGHTS_CODE = 'FASTCOMPUTE_LOWRIGHTS';
const QEMU_CHANGED_CODE = 'FASTCOMPUTE_QEMU_CHANGED';
const QEMU_REL = 'vendor/qemu/qemu-system-x86_64.exe'; // QEMU in the list of shipped files

// (English names; Windows in other languages shows translated names, so the app itself never reads them: tests only.)
const LOW_RE = /Mandatory Label\\Low Mandatory Level/i;
let queue = Promise.resolve(); // one prepare() at a time
let appAsar; // the installed app's resources\app.asar, null in a dev copy (undefined: not looked for yet)
let shippedQemu = null; // QEMU's [size, sha256] in its list

// icacls exits with an error code when it can't change something (without /C it stops at the first one). A path that
// does not exist is no error for it ("processed 0 files"), so the callers check that first.
function icacls(args) {
  return new Promise((resolve) => {
    execFile('icacls', args, { windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

const coded = (text, code) => Object.assign(new Error(text), { code });

/** True when the file or folder has the Low label (tests and checks on English Windows). */
async function isLow(target) {
  const r = await icacls([target]);
  return r.ok && LOW_RE.test(r.out);
}

// The label an object has itself, as icacls lists it: "<name>:(NW)", or a folder's that what is made in it gets too:
// "<name>:(OI)(CI)(NW)". One it only has from its folder ("(I)...") does not count. The name is translated on
// non-English Windows, the flags are not. null: no label of its own.
async function ownLabel(target) {
  const r = await icacls([target, '/L']);
  if (!r.ok) return null;
  for (const raw of r.out.split(/\r?\n/)) {
    const line = raw.toLowerCase().startsWith(target.toLowerCase()) ? raw.slice(target.length) : raw;
    const m = /^\s*(\S.*):((?:\((?:OI|CI)\))*)\(NW\)\s*$/.exec(line);
    if (m) return { name: m[1], passesOn: m[2].includes('(OI)') && m[2].includes('(CI)') };
  }
  return null;
}

// A real folder or file, not a link to somewhere else (low-rights code can make links where it writes).
function plain(target, kind) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    throw new Error(`${target} is not there`);
  }
  if (st.isSymbolicLink() || !(kind === 'folder' ? st.isDirectory() : st.isFile())) throw new Error(`${target} is not a plain ${kind}`);
}

// One label on the object itself (/L: a link would get it, never what it points to; and never /T).
async function setLabel(target, level) {
  const r = await icacls([target, '/setintegritylevel', level, '/L', '/Q']);
  if (!r.ok) throw new Error(`could not set ${level} rights on ${target} (${r.out.slice(0, 200)})`);
}

// A folder QEMU writes: its own label (OI)(CI)Low, which everything made in it later gets too. Set only while it has
// none (a new folder, or one from before low rights), never again over what QEMU wrote there. Returns the label's name.
async function lowFolder(dir) {
  plain(dir, 'folder');
  let own = await ownLabel(dir);
  if (!own || !own.passesOn) {
    await setLabel(dir, '(OI)(CI)Low');
    own = await ownLabel(dir);
  }
  if (!own || !own.passesOn) throw new Error(`${dir} has no low-rights label`);
  return own.name;
}

/** Sets one file's label: 'Low' (a low-rights QEMU may write it) or 'Medium' (normal). */
async function labelFile(file, level) {
  plain(file, 'file');
  await setLabel(file, level);
}

// The installed app's resources\app.asar (next to FastCompute.exe, which also runs the engine); null in a dev copy.
function installedAsar() {
  if (appAsar === undefined) {
    const asar = path.join(path.dirname(process.execPath), 'resources', 'app.asar');
    appAsar = fs.existsSync(asar) ? asar : null;
  }
  return appAsar;
}

// QEMU's [size, sha256] in the tamper lock's list (manifest.json inside app.asar; read once, it can't change while
// FastCompute runs).
function qemuEntry(asar) {
  if (!shippedQemu) {
    const files = JSON.parse(fs.readFileSync(path.join(asar, 'manifest.json'), 'utf8')).files || {};
    const key = Object.keys(files).find((k) => k.toLowerCase() === QEMU_REL);
    const entry = key ? files[key] : null;
    if (!Array.isArray(entry) || !Number.isInteger(entry[0]) || !/^[0-9a-f]{64}$/.test(entry[1])) {
      throw new Error(`${QEMU_REL} is not in the list of shipped files`);
    }
    shippedQemu = [entry[0], entry[1]];
  }
  return shippedQemu;
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    fs.createReadStream(file)
      .on('data', (d) => {
        size += d.length;
        hash.update(d);
      })
      .on('error', reject)
      .on('end', () => resolve({ size, sha256: hash.digest('hex') }));
  });
}

/**
 * QEMU's own file must be exactly the one FastCompute shipped (size and SHA-256 in the tamper lock's list): low-rights
 * code could rewrite it while no QEMU runs. Throws QEMU_CHANGED (details in the log) when it is not or can't be checked.
 * A dev copy has no list: returns false (logged unless quiet). Once QEMU runs, its file can't be rewritten (Windows
 * refuses), so a check right after it started proves which program runs.
 */
async function checkQemu(exe, log = () => {}, { quiet = false } = {}) {
  const asar = installedAsar();
  if (!asar) {
    if (!quiet) log("QEMU's file is not checked (a dev copy has no list of shipped files)");
    return false;
  }
  let want;
  let got;
  try {
    want = qemuEntry(asar);
    got = await hashFile(exe);
  } catch (e) {
    log(`QEMU's file could not be checked, so QEMU does not start: ${e.message}`);
    throw coded(QEMU_CHANGED, QEMU_CHANGED_CODE);
  }
  if (got.size !== want[0] || got.sha256 !== want[1]) {
    log(`QEMU's file ${exe} is not the one FastCompute shipped (${got.size} bytes, sha256 ${got.sha256}), so QEMU does not start`);
    throw coded(QEMU_CHANGED, QEMU_CHANGED_CODE);
  }
  return true;
}

// Always on in the installed app; a dev copy can turn it off (FASTCOMPUTE_QEMU_LOWRIGHTS=0).
function lowRightsOn(log) {
  if (process.env.FASTCOMPUTE_QEMU_LOWRIGHTS !== '0') return true;
  if (!installedAsar()) return false;
  log('FASTCOMPUTE_QEMU_LOWRIGHTS=0 is ignored: the installed app always runs QEMU with low rights');
  return true;
}

function failed(e, log) {
  if (e && e.code === QEMU_CHANGED_CODE) return e;
  log(`low rights could not be set up, so QEMU does not start: ${e && e.message}`);
  return coded(LOWRIGHTS_FAILED, LOWRIGHTS_CODE);
}

/**
 * Right after a mini-PC's folder is made, and before every start (before anything is written in it): gives the folder
 * low rights if it has none yet. True when it has them; false when low rights are off; throws LOWRIGHTS_FAILED.
 */
async function prepareFolder(dir, log = () => {}) {
  if (process.platform !== 'win32' || !lowRightsOn(log)) return false;
  try {
    await lowFolder(path.resolve(dir));
    return true;
  } catch (e) {
    throw failed(e, log);
  }
}

async function prepareNow({ exe, dirs, files, log }) {
  const checked = await checkQemu(exe, log);
  if (!lowRightsOn(log)) {
    // Dev copy, low rights off: QEMU's file must be normal (an earlier run may have labelled it Low, and a low QEMU
    // could not write a folder that was not labelled).
    try {
      await setLabel(exe, 'Medium');
    } catch (e) {
      log(`QEMU's rights could not be set back to normal: ${e.message}`);
    }
    return false;
  }
  try {
    const names = [];
    for (const dir of dirs) names.push(await lowFolder(path.resolve(dir)));
    for (const file of files) await labelFile(path.resolve(file), 'Low');
    plain(exe, 'file');
    await setLabel(exe, 'Low');
    // Read back: QEMU's file has its own label, the same low one as the folders it writes.
    const own = await ownLabel(exe);
    if (!own || names.some((n) => n !== own.name)) throw new Error(`${exe} did not get the low-rights label`);
    log(`QEMU runs with low rights (low integrity)${checked ? "; QEMU's file is the one FastCompute shipped" : ''}`);
    return true;
  } catch (e) {
    throw failed(e, log);
  }
}

/**
 * Just before QEMU starts: QEMU's file must be the one shipped (checkQemu), `dirs` (the only places QEMU writes) must
 * have their folder label, `files` (what QEMU writes there) get their own Low label, and then QEMU itself.
 * Resolves true when QEMU will run with low rights; false only when they are off (a dev copy) or not on Windows.
 * Rejects with LOWRIGHTS_FAILED or QEMU_CHANGED (details in the log): then that QEMU must not start.
 */
function prepare({ exe, dirs = [], files = [], log = () => {} }) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const run = queue.then(() => prepareNow({ exe, dirs, files, log }));
  queue = run.catch(() => {});
  return run;
}

// Tests only: forget what was looked up; { asar, qemu } act as the installed app with that list entry for QEMU.
function reset({ asar, qemu } = {}) {
  appAsar = asar;
  shippedQemu = qemu || null;
}

module.exports = {
  prepare, prepareFolder, checkQemu, labelFile, isLow, installedAsar, reset, LOWRIGHTS_FAILED, QEMU_CHANGED, LOWRIGHTS_CODE, QEMU_CHANGED_CODE,
};