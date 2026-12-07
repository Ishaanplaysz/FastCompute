'use strict';
// Smoke test of encrypted data-disk backup and restore (standby-host failover).
//   node scripts/dev.mjs node scripts/vm-backup-smoke.js [--accel auto|whpx|tcg] [--verbose]
// VM A: format + write files, live backup while a writer is running, offline
// backup. VM B (another folder, bigger disk) starts from the live backup:
// the old passphrase must unlock it (not format it) and the files must match.

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('ssh2');
const paths = require('../engine/vm/paths');
const qemu = require('../engine/vm/qemu');
const { ensureBaseImage } = require('../engine/vm/base-image');
const { MiniPC } = require('../engine/vm/minipc');
const { newSshKey } = require('../engine/identity');

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const accel = opt('--accel') || 'auto';
const verbose = argv.includes('--verbose');
const PASS = 'correct horse battery staple';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  (${detail})` : ''}`);
}

function connect(port, privateKey) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => resolve(c));
    c.on('error', reject);
    c.connect({ host: '127.0.0.1', port, username: 'fc', privateKey, readyTimeout: 30_000, hostVerifier: () => true });
  });
}

function exec(client, command, stdin) {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      let code = null;
      stream.on('data', (d) => { stdout += d; });
      stream.stderr.on('data', (d) => { stderr += d; });
      stream.on('exit', (c) => { code = c; });
      stream.on('close', () => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
      if (stdin !== undefined) stream.end(stdin);
      else stream.end();
    });
  });
}

const mib = (b) => `${(b / 2 ** 20).toFixed(1)} MiB`;

async function main() {
  const tAll = Date.now();
  await ensureBaseImage({ onProgress: (pct, text) => console.log(`  base image ${pct}% ${text}`) });
  const renter = newSshKey('smoke-renter');
  const fcnet = newSshKey('smoke-fcnet');
  const stamp = Date.now();
  const root = path.join(paths.appDataDir(), 'vms');
  const dirA = path.join(root, `bk-a-${stamp}`);
  const dirB = path.join(root, `bk-b-${stamp}`);
  const dirC = path.join(root, `bk-c-${stamp}`);
  const liveBackup = path.join(root, `bk-live-${stamp}.qcow2`);
  const offlineBackup = path.join(root, `bk-offline-${stamp}.qcow2`);
  const evil = path.join(root, `bk-evil-${stamp}.qcow2`);
  const evilBacking = path.join(root, `bk-evil-${stamp}.txt`);
  const log = (line) => { if (verbose) console.log(`  ${line}`); };
  const common = { cores: 2, ramGb: 1, renterKey: renter.public, fcnetKey: fcnet.public, accel, log };
  const vmA = new MiniPC({ id: `bk-a-${stamp}`, dir: dirA, diskGb: 2, ...common });
  const vmB = new MiniPC({ id: `bk-b-${stamp}`, dir: dirB, diskGb: 3, restoreDataDisk: liveBackup, ...common });
  let sshA;
  let sshB;
  try {
    // --- VM A: the renter's original mini-PC
    await vmA.start();
    check('VM A boots', vmA.state === 'running', `${(vmA.bootMs / 1000).toFixed(1)} s`);
    sshA = await connect(vmA.sshPort, renter.private);
    let r = await exec(sshA, 'sudo -n /usr/local/sbin/fc-unlock', `${PASS}\n`);
    check('A: fc-unlock -> formatted', r.code === 0 && r.stdout === 'formatted', r.stdout || r.stderr);
    r = await exec(sshA, 'cd ~/data && echo "hello from host A" > hello.txt && head -c 8388608 /dev/urandom > blob.bin && sync && sha256sum blob.bin | cut -d" " -f1');
    const blobSha = r.stdout;
    check('A: wrote hello.txt + 8 MiB blob, synced', r.code === 0 && /^[0-9a-f]{64}$/.test(blobSha), blobSha.slice(0, 16));
    // Keep the guest writing while the backup runs (the copy must still be consistent).
    await exec(sshA, 'nohup sh -c "dd if=/dev/urandom of=$HOME/data/during.bin bs=1M count=150 conv=fsync" </dev/null >/dev/null 2>&1 &');

    const progress = [];
    const t0 = Date.now();
    const first = vmA.backupDataDisk(liveBackup, { onProgress: (p) => progress.push(p) });
    const second = await vmA.backupDataDisk(`${liveBackup}.2`).then(() => null, (e) => e);
    check('second concurrent backup refused', second && /already running/.test(second.message), second && second.message);
    const { bytes } = await first;
    const liveMs = Date.now() - t0;
    check('A: live backup while running', bytes > 0 && vmA.state === 'running',
      `${mib(bytes)} in ${(liveMs / 1000).toFixed(1)} s, progress ${progress.length} updates, last ${progress[progress.length - 1]}%`);
    const info = await qemu.imageInfo(liveBackup);
    check('backup is a standalone qcow2', info.format === 'qcow2' && !info['backing-filename'] && !fs.existsSync(`${liveBackup}.part`),
      `virtual ${(info['virtual-size'] / 2 ** 30).toFixed(1)} GiB, allocated ${mib(info['actual-size'])}`);
    r = await exec(sshA, 'sleep 1; stat -c %s ~/data/during.bin 2>/dev/null');
    check('A: guest kept running and writing during the backup', r.code === 0, `during.bin now ${r.stdout || 0} bytes`);

    sshA.end();
    sshA = null;
    await vmA.stop();
    const t1 = Date.now();
    const off = await vmA.backupDataDisk(offlineBackup);
    check('A: offline backup (VM stopped)', off.bytes > 0, `${mib(off.bytes)} in ${((Date.now() - t1) / 1000).toFixed(1)} s`);

    // --- VM B: the standby host takes over from the live backup
    await vmB.start();
    check('B: boots from the restored data disk', vmB.state === 'running', `${(vmB.bootMs / 1000).toFixed(1)} s`);
    sshB = await connect(vmB.sshPort, renter.private);
    r = await exec(sshB, 'sudo -n /usr/local/sbin/fc-unlock', 'wrong passphrase\n');
    check('B: wrong passphrase -> exit 2', r.code === 2, `exit ${r.code}`);
    r = await exec(sshB, 'sudo -n /usr/local/sbin/fc-unlock', `${PASS}\n`);
    check('B: right passphrase -> unlocked (not formatted)', r.code === 0 && r.stdout === 'unlocked', r.stdout || r.stderr);
    r = await exec(sshB, 'cat ~/data/hello.txt; sha256sum ~/data/blob.bin | cut -d" " -f1; df -h ~/data | tail -1');
    const [hello, sha, df] = r.stdout.split('\n');
    check('B: hello.txt restored', hello === 'hello from host A', hello);
    check('B: 8 MiB blob intact (sha256)', sha === blobSha, sha && sha.slice(0, 16));
    check('B: filesystem grown to the 3 GB disk', / (2\.[89]|3\.0)G /.test(` ${(df || '').replace(/\s+/g, ' ')} `), (df || '').replace(/\s+/g, ' '));
    sshB.end();
    sshB = null;

    // --- a restore image that references a host file must be refused
    fs.writeFileSync(evilBacking, 'host secret\n');
    await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', evilBacking, '-F', 'raw', evil, '1G']);
    const vmC = new MiniPC({ id: `bk-c-${stamp}`, dir: dirC, diskGb: 1, restoreDataDisk: evil, ...common });
    const evilErr = await vmC.start().then(() => null, (e) => e);
    check('restore refuses a qcow2 with a backing file', evilErr && /standalone/.test(evilErr.message), evilErr && evilErr.message.split('\n')[0]);
    await vmC.destroy();
  } finally {
    if (sshA) sshA.end();
    if (sshB) sshB.end();
    for (const vm of [vmA, vmB]) await vm.destroy().catch((e) => console.error(`cleanup ${vm.id}: ${e.message}`));
    for (const f of [liveBackup, `${liveBackup}.2`, `${liveBackup}.part`, offlineBackup, evil, evilBacking]) {
      fs.rmSync(f, { force: true });
    }
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${((Date.now() - tAll) / 1000).toFixed(0)} s`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(`FAIL  ${err.stack || err.message}`);
  process.exitCode = 1;
});
