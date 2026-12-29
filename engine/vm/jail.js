'use strict';
// The second lock around a rented PC's program (QEMU). Low rights (lowrights.js) keep it from changing this PC's files;
// inside fc-jail.exe (scripts/fc-jail.cs) it can't open them either, only the few files of its own mini-PC.
// - Every mini-PC has its own SID, so one can't open another's disks. What they share (QEMU's folder, the base images)
//   has one SID for all, for reading only (READERS; a mini-PC's id can't have a '*').
// - Once per run of FastCompute a tiny empty PC starts in the lock first (ready), with fewer of Windows' own protections
//   (WORDS) if this Windows refuses some; a PC that is only busy gets the same ones once more. When that worked, a mini-PC
//   that can't start in the lock does not start, so nothing a renter does can switch it off. When it never works,
//   mini-PCs run with low rights only (the log says why).
// A dev copy uses %LOCALAPPDATA%\FastCompute\test\fc-jail\fc-jail.exe; FASTCOMPUTE_QEMU_JAIL=0 turns the lock off there.
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lowrights = require('./lowrights');
const paths = require('./paths');
const qemu = require('./qemu');
const { Qmp } = require('./qmp');

// All but "no programs with a low label" (bit 56): lowrights.js gives QEMU's own program that label.
const WORDS = [['0011010101111100', '0110000011011000'], ['0011010101111100', '0'], ['0', '0']];
const BUSY_MS = 90_000; // one step takes 1 to 3 seconds, on a very busy PC 20 times that
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let found = null; // a promise: the words that work on this PC, or null

function sidFor(id) {
  const h = crypto.createHash('sha256').update(`FastCompute mini-PC ${id}`).digest();
  return `S-1-9-${[0, 4, 8, 12, 16, 20, 24].map((at) => h.readUInt32LE(at)).join('-')}`;
}
const READERS = sidFor('*');

function launcher() {
  const exe = lowrights.installedAsar()
    ? path.join(path.dirname(process.execPath), 'resources', 'app', 'bin', 'fc-jail.exe')
    : path.join(process.env.LOCALAPPDATA || '', 'FastCompute', 'test', 'fc-jail', 'fc-jail.exe');
  return fs.existsSync(exe) ? exe : null;
}

async function grant(kind, sid, file) {
  const r = await qemu.run(launcher(), ['grant', `${kind}=${sid}=${file}`], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `fc-jail ended with ${r.code}`);
}

// `inside` resolves once QEMU runs in the lock; from then on pid and kill() are QEMU's own.
function start(words, own, args, { dir, write = [], read = [], shared = [], memoryMb }) {
  const files = [['--write', write], ['--read', read], ['--shared', shared]].flatMap(([o, list]) => list.flatMap((f) => [o, f]));
  const child = spawn(launcher(), ['run', '--sid', own, '--sid', READERS, '--dir', dir, '--memory', String(memoryMb),
    '--m1', words[0], '--m2', words[1], ...files, '--', paths.qemuSystemExe(), ...args],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); // standard input stays open: QEMU ends when it closes
  child.stdin.on('error', () => {});
  const stopLauncher = child.kill.bind(child);
  let out = '';
  let err = '';
  child.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
  child.inside = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the lock did not answer')), BUSY_MS);
    child.stdout.on('data', (d) => {
      const m = /^FCJAIL \{"pid":(\d+)\}/.exec(out += d);
      if (!m) return;
      clearTimeout(timer);
      child.pid = Number(m[1]);
      // The launcher keeps QEMU's process open until it ends itself, so the number stays QEMU's until then.
      child.kill = () => {
        if (child.exitCode !== null) return false;
        try { return process.kill(child.pid); } catch { return stopLauncher(); }
      };
      resolve();
    });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code) => { clearTimeout(timer); reject(new Error(err.trim() || `the lock ended with ${code}`)); });
  });
  child.inside.catch(() => {});
  return child;
}

async function trial(words, log) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fc-lock-'));
  let child; let qmp; let slow;
  try {
    await lowrights.prepareFolder(dir, log); // the low label first, or the locked QEMU can't write there
    await lowrights.checkQemu(paths.qemuSystemExe(), log, { quiet: true });
    const disk = path.join(dir, 'disk.qcow2');
    await qemu.qemuImg(['create', '-q', '-f', 'qcow2', disk, '64M']);
    const port = await qemu.freePort();
    child = start(words, sidFor('trial*'), ['-nodefaults', '-no-user-config', '-display', 'none', '-vga', 'none', '-monitor', 'none',
      '-L', paths.qemuDataDir(), '-machine', 'q35', ...qemu.accelArgs(await qemu.resolveAccel('auto')), '-smp', '1', '-m', '64',
      '-drive', `file=${qemu.optValue(disk)},if=none,id=root,format=qcow2`, '-device', 'virtio-blk-pci,drive=root,num-queues=1',
      '-netdev', 'user,id=n0,restrict=on,ipv6=off', '-device', 'virtio-net-pci,netdev=n0', '-device', 'virtio-rng-pci',
      '-qmp', `tcp:127.0.0.1:${port},server=on,wait=off`], { dir, write: [disk], memoryMb: 2112 });
    const ended = new Promise((r) => child.once('exit', r));
    await child.inside;
    for (const until = Date.now() + BUSY_MS; !qmp;) {
      try { qmp = await Qmp.connect(port, { timeoutMs: 30_000 }); } catch (e) { if (Date.now() > until || child.exitCode !== null) throw e; await sleep(100); }
    }
    const { status } = await qmp.execute('query-status', undefined, { timeoutMs: BUSY_MS });
    if (status !== 'running') throw new Error(`the test PC is ${status}`);
    qmp.execute('quit').catch(() => {});
    const code = await Promise.race([ended, new Promise((r) => { slow = setTimeout(r, BUSY_MS, 'no end'); })]);
    if (code !== 0) throw new Error(`the test PC ended with ${code}`);
  } catch (e) {
    e.busy = !child || child.exitCode === null; // QEMU did not end by itself, so Windows may have refused nothing
    throw e;
  } finally {
    clearTimeout(slow);
    qmp?.close();
    if (child && child.exitCode === null) child.kill();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }).catch(() => {});
  }
}

// The first of WORDS that works.
async function strongest(attempt, log) {
  let why;
  let patience = 1;
  for (let i = 0; i < WORDS.length; i++) {
    try {
      await attempt(WORDS[i]);
      log(`the second lock works here (${WORDS[i].join(', ')})`);
      return WORDS[i];
    } catch (e) {
      why = e;
      log(`the second lock with ${WORDS[i].join(', ')}: ${e.message}`);
      if (e.busy && patience-- > 0) i--; // the same words once more, not fewer of them
    }
  }
  throw why;
}

async function find(log) {
  if (process.platform !== 'win32' || (process.env.FASTCOMPUTE_QEMU_JAIL === '0' && !lowrights.installedAsar())) return null;
  if (!launcher()) { log('the second lock is off: fc-jail.exe is missing'); return null; }
  let why;
  for (const kind of ['tree', 'tree-again']) {
    await grant(kind, READERS, paths.qemuSystemExe()).catch((e) => log(`QEMU's folder: ${e.message}`)); // the test decides
    try { return await strongest((words) => trial(words, log), log); } catch (e) { why = e; }
    if (why.busy) break; // (the second way to open QEMU's folder can't help then)
  }
  log(`the second lock does not work on this PC, low rights only: ${why.message}`);
  return null;
}

const ready = ({ log = () => {} } = {}) => (found ??= find(log).catch((e) => { log(`the second lock is off: ${e.message}`); return null; }));

async function forPc(id, { log } = {}) {
  const words = await ready({ log });
  const own = sidFor(id);
  return words && { spawn: (args, opts) => start(words, own, args, opts), mayWrite: (file) => grant('write', own, file) };
}

module.exports = { ready, forPc, sidFor, READERS, WORDS, strongest };
