'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { OsStorage } = require('../app/main/os-storage');
const { cleanup, recordInstallation } = require('../app/main/uninstall-data');
const { Profile } = require('../engine/profile');
const { HostStore } = require('../engine/storage/host-store');
const { sha256hex } = require('../engine/storage/protocol');

const iso = 'ubuntu-26.04.1-desktop-amd64.iso';
const write = (dir, file, text = 'data') => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
};

function fixture(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-uninstall-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(tmp, 'Programs', 'FastCompute');
  const root = path.join(tmp, 'FastCompute');
  const parent = path.join(tmp, 'My disks');
  const shared = path.join(tmp, 'Shared files');
  for (const dir of [install, parent, shared]) fs.mkdirSync(dir, { recursive: true });
  const profile = new Profile({ root });
  const storage = new OsStorage(profile.dir);
  const drive = path.parse(tmp).root;
  const localDrives = new Set([process.platform === 'win32' ? drive.toLowerCase() : drive]);
  const remove = (...pids) => cleanup({ root, install, localDrives, activePids: new Set(pids) });
  return { tmp, root, install, parent, shared, profile, storage, remove };
}

async function choose({ storage, parent, profile, install }) {
  recordInstallation(profile.dir, install);
  await storage.open();
  storage.preview(parent);
  await storage.confirm();
  assert.ok(storage.ready && storage.saved, storage.error);
  return storage.folder;
}

test('uninstall removes the installed profile, disks, downloads and backups but not the chosen parent', async (t) => {
  const f = fixture(t);
  const { root, install, parent, profile, remove } = f;
  const folder = await choose(f);
  const id = randomUUID();
  const personal = write(parent, iso);
  await profile.unlockSecrets(null);
  profile.writeSecret('accounts', { list: [] });
  profile.writeSecret(`rental-${id}`, { test: true });
  profile.loadSettings();
  profile.updateSettings({ startWithWindows: false });
  write(profile.dir, `keys/renter-${id}`);
  write(profile.dir, 'tor/control-port.txt');
  write(root, 'logs/default.log.old');
  for (const file of [
    'Local Storage/leveldb/LOG', 'Extension State/CURRENT', 'GPUPersistentCache/DawnGraphiteCache/index',
    'Shared Dictionary/cache/index', 'Shared Dictionary/db-journal', 'declarative_performance_observer.db',
    'declarative_performance_observer.db-journal', 'lockfile',
  ]) write(root, `electron/default/${file}`);
  write(root, 'updates/FastCompute-Setup-V0.0.3.0.exe.part');
  write(root, 'hotfix/staged/5/files/engine/main.js');
  write(root, 'hub-local/db/PG_VERSION');
  write(root, 'hub-local/db/pg_hosts.conf');
  for (const file of [
    `downloads/${iso}`, `downloads/${iso}.part.json`, `downloads/${iso}.part.2`, `downloads/${iso}.verified.json`,
    'downloads/ubuntu-26.10-server-cloudimg-amd64.img.sha256.json', 'images/fc-ubuntu2604-desktop-v4.qcow2',
    'images/fc-ubuntu2604-v4.build/serial.net.log.previous', 'images/fc-ubuntu-srv-v1.verified.json',
    `vms/${id}.json`, `vms/${id}/data.qcow2`, `vm-backups/${id}/data.qcow2.part`, `vm-backups-out/${id}.qcow2`,
  ]) write(folder, file);
  write(folder, `vms/${id}/minipc.json`, JSON.stringify({ id }));
  const gpuId = randomUUID();
  write(folder, `vms/${gpuId}/minipc.json`, JSON.stringify({ id: gpuId }));
  for (const file of ['root.vhdx', 'data.vhdx', 'swap.new.vhdx', 'seed.vhd', 'seed.new.img']) write(folder, `vms/${gpuId}/${file}`);
  for (const file of ['gpu-pc.json', 'gpu-pc-running.json', 'gpu-pc-hung.json', `computer-${id}.json`]) write(profile.dir, file);
  for (const file of ['/root.vhdx', '/wsl-lib/libdxcore.so', '.checked.json', '.build/vm/root.qcow2', '.downloads/x.zip.part', '.old/root.vhdx']) {
    for (const os of ['ubuntu2604', 'ubuntu2610']) write(root, `images/fc-${os}-gpu-v1${file}`);
  }
  write(install, 'images/fc-base-v4.qcow2');
  write(install, `vendor/downloads/${iso}`);
  assert.deepEqual(remove(), { busy: false, issues: [] });
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(fs.readdirSync(install), []);
  assert.deepEqual(fs.readdirSync(parent), [iso]);
  assert.equal(fs.readFileSync(personal, 'utf8'), 'data');
});

test('only recognized files and indexed, correctly named encrypted chunks are removed', async (t) => {
  const f = fixture(t);
  const { root, profile, shared, install, remove } = f;
  const folder = await choose(f);
  const store = new HostStore({ indexFile: profile.path('storage-index.json'), folder: shared });
  const rental = store.open(randomUUID());
  const data = Buffer.from('test storage');
  const hash = sha256hex(data);
  await store.put(rental, 1000000, hash, data);
  store.close();
  const blob = store.blobPath(rental, hash);
  const kept = [
    write(root, 'personal.txt'), write(profile.dir, 'notes.json'), write(root, 'electron/default/other.txt'),
    write(root, 'images/my-gpu-v1/root.vhdx'), write(folder, 'images/family.vhdx'),
    write(root, 'electron/default/other.db'), write(root, 'hub-local/db/my_hosts.conf'),
    write(install, 'images/family.qcow2'), write(folder, 'images/photos/picture.jpg'), write(folder, 'important.txt'),
    write(folder, 'downloads/another.iso'), write(folder, 'vms/my-test/data.qcow2'),
    write(shared, 'leave alone.txt'), write(rental.dir, `aa/${'a'.repeat(64)}.blob`),
    write(shared, `not-indexed/${hash.slice(0, 2)}/${hash}.blob`, data),
  ];
  const ours = write(folder, `downloads/${iso}`);
  assert.deepEqual(remove(), { busy: false, issues: [] });
  assert.ok(!fs.existsSync(ours) && !fs.existsSync(blob));
  for (const file of kept) assert.ok(fs.existsSync(file), file);
});

test('a disk that Windows still holds for a moment is removed as soon as it is free', { skip: process.platform !== 'win32' }, async (t) => {
  const { root, profile, remove } = fixture(t);
  const disk = write(profile.dir, `vms/${randomUUID()}/data.vhdx`);
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$f = [IO.File]::Open($env:FC_DISK, 'Open', 'Read', 'None'); 'held'; Start-Sleep -Milliseconds 1500; $f.Dispose()"],
  { env: { ...process.env, FC_DISK: disk }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => holder.kill());
  await once(holder.stdout, 'data');
  assert.throws(() => fs.unlinkSync(disk), { code: 'EBUSY' });
  assert.deepEqual(remove(), { busy: false, issues: [] });
  assert.equal(fs.existsSync(root), false);
});

test('a running host blocks removal; other profiles keep shared disks, chunks and common state', async (t) => {
  const f = fixture(t);
  const { root, profile, shared, install, tmp, remove } = f;
  const folder = await choose(f);
  const other = new Profile({ root, name: 'other' });
  recordInstallation(other.dir, tmp);
  recordInstallation(other.dir, install); // launching another copy cannot take over this profile
  fs.copyFileSync(f.storage.file, other.path('os-storage.backup.json'));
  const control = write(profile.dir, 'control.json', '{"pid":42}');
  const image = write(folder, `downloads/${iso}`);
  const otherSettings = write(other.dir, 'settings.json', '{}');
  const common = write(root, 'updates/last-version.json');
  const id = randomUUID();
  const index = JSON.stringify({ v: 1, rentals: { [id]: { folder: shared } } });
  for (const p of [profile, other]) write(p.dir, 'storage-index.json', index);
  const hash = sha256hex(Buffer.from('data'));
  const chunk = write(shared, `${id}/${hash.slice(0, 2)}/${hash}.blob`);
  assert.equal(remove(42).busy, true);
  assert.ok(fs.existsSync(control));
  assert.deepEqual(remove(), { busy: false, issues: [] });
  assert.equal(fs.existsSync(profile.dir), false);
  for (const file of [image, otherSettings, common, chunk, other.path('storage-index.json')]) {
    assert.ok(fs.existsSync(file), file);
  }
});

test('wrong markers, conflicting records, linked folders and unavailable drives do not grant deletion', (t) => {
  for (const fault of ['marker', 'records', 'junction', 'offline']) {
    const { profile, parent, shared, install, remove } = fixture(t);
    recordInstallation(profile.dir, install);
    const folder = path.join(parent, 'FastCompute OS');
    const record = { folder, id: 'a'.repeat(32) };
    write(profile.dir, 'os-storage.json', JSON.stringify(record));
    write(folder, '.fastcompute-storage', fault === 'marker' ? 'b'.repeat(32) : record.id);
    if (fault === 'records') write(profile.dir, 'os-storage.backup.json', JSON.stringify({ ...record, id: 'c'.repeat(32) }));
    if (fault === 'junction') fs.symlinkSync(shared, path.join(folder, 'downloads'), 'junction');
    const target = write(folder, `downloads/${iso}`);
    if (fault === 'offline') fs.renameSync(folder, `${folder}-unplugged`);
    assert.ok(remove().issues.length, fault);
    if (fault === 'offline') fs.renameSync(`${folder}-unplugged`, folder);
    assert.equal(fs.readFileSync(target, 'utf8'), 'data', fault);
    assert.ok(fs.existsSync(path.join(folder, '.fastcompute-storage')), fault);
  }
});

test('legacy app disks are removed, but a development or unclaimed named profile stays intact', (t) => {
  const { root, profile, remove } = fixture(t);
  const id = randomUUID();
  const disk = write(profile.dir, `vms/${id}/root.qcow2`);
  const other = write(root, 'profiles/unclaimed/settings.json');
  assert.deepEqual(remove(), { busy: false, issues: [] });
  assert.equal(fs.existsSync(disk), false);
  assert.ok(fs.existsSync(other));
  const dev = write(root, 'dev/package.json');
  const devSettings = write(profile.dir, 'settings.json');
  assert.deepEqual(remove(), { busy: false, issues: [] });
  assert.ok(fs.existsSync(dev) && fs.existsSync(devSettings));
});
