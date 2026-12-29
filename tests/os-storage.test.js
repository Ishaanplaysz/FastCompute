'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OsStorage } = require('../app/main/os-storage');
const { Profile } = require('../engine/profile');
const paths = require('../engine/vm/paths');
const ubuntu = require('../engine/vm/ubuntu-image');
const desktop = require('../engine/vm/ubuntu-desktop-iso');
const alpine = require('../engine/vm/base-image');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-storage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const profile = path.join(root, 'profiles', 'default');
  const drive = path.join(root, 'My disks');
  fs.mkdirSync(drive);
  return { root, profile, drive, setup: () => new OsStorage(profile) };
}

function env(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const old = process.env[key];
    t.after(() => {
      if (old == null) delete process.env[key];
      else process.env[key] = old;
    });
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
}

test('browsing writes nothing, handles no OneDrive and checks all configured sync roots', async (t) => {
  const { root, profile, drive, setup } = fixture(t);
  env(t, { OneDrive: null, OneDriveConsumer: null, OneDriveCommercial: null });
  const s = setup();
  await s.open();
  assert.equal(s.ready, false);
  s.preview(drive);
  assert.equal(s.error, null);
  assert.equal(s.folder, path.join(drive, 'FastCompute OS'));
  assert.equal(fs.existsSync(s.folder), false);
  assert.deepEqual(fs.readdirSync(profile), []);

  process.env.OneDrive = profile;
  process.env.OneDriveCommercial = drive;
  s.preview(drive);
  assert.match(s.error, /OneDrive/);
  assert.equal(s.view().canUse, false);
  await s.confirm();
  assert.equal(s.ready, false);
  const other = path.join(root, 'My disks elsewhere');
  fs.mkdirSync(other);
  s.preview(other);
  assert.equal(s.error, null);
});

test('unusable locations cannot be confirmed or change existing files', async (t) => {
  const { root, drive, setup } = fixture(t);
  const s = setup();
  await s.open();
  const link = path.join(root, 'link');
  fs.symlinkSync(drive, link, 'junction');
  for (const bad of [link, 'relative', '\\\\server\\share', path.join(root, 'missing')]) {
    s.preview(bad);
    assert.equal(s.view().canUse, false);
    assert.ok(s.error);
  }
  s.preview(drive);
  const space = t.mock.method(fs, 'statfsSync', () => ({ bavail: 5999999, bsize: 1000 }));
  await s.confirm();
  assert.match(s.error, /6 GB/);
  assert.equal(s.ready, false);
  assert.equal(fs.existsSync(s.folder), false);
  space.mock.restore();
  fs.mkdirSync(s.folder);
  const kept = path.join(s.folder, 'keep');
  fs.writeFileSync(kept, 'not ours');
  await s.confirm();
  assert.match(s.error, /already exists/);
  assert.equal(fs.readFileSync(kept, 'utf8'), 'not ours');
  assert.equal(fs.existsSync(s.file), false);
});

test('saved disks survive a lost settings file; a disconnected, replaced or unwritable drive blocks startup', async (t) => {
  const { drive, setup } = fixture(t);
  const first = setup();
  await first.open();
  first.preview(drive);
  await first.confirm();
  assert.ok(first.ready, first.error);
  const folder = first.folder;
  const marker = path.join(folder, '.fastcompute-storage');
  const id = fs.readFileSync(marker, 'utf8');
  const reopened = setup();
  await reopened.open();
  assert.equal(reopened.folder, folder);
  assert.ok(reopened.ready, reopened.error);
  fs.writeFileSync(first.file, '{');
  const fallback = setup();
  await fallback.open();
  assert.ok(fallback.ready, fallback.error);
  assert.equal(fallback.folder, folder);
  fs.unlinkSync(first.file);
  fs.renameSync(folder, `${folder}-unplugged`);
  const retry = setup();
  await retry.open({ devPaths: true });
  assert.equal(retry.ready, false);
  assert.equal(retry.view().retry, true);
  assert.match(retry.error, /Reconnect/);
  assert.equal(fs.existsSync(folder), false);
  fs.renameSync(`${folder}-unplugged`, folder);
  fs.writeFileSync(marker, 'x'.repeat(id.length));
  await retry.confirm();
  assert.equal(retry.ready, false);
  fs.writeFileSync(marker, id);
  const write = t.mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('Read only'), { code: 'EROFS' }); });
  await retry.confirm();
  assert.equal(retry.ready, false);
  write.mock.restore();
  await retry.confirm();
  assert.ok(retry.ready, retry.error);
  assert.equal(retry.error, null);
  assert.equal(retry.folder, folder);
});

test('a damaged record with no backup requires an explicit new choice, even with existing settings', async (t) => {
  const { profile, drive, setup } = fixture(t);
  fs.mkdirSync(profile, { recursive: true });
  const s = setup();
  fs.writeFileSync(s.file, '{"id":null}');
  const settings = path.join(profile, 'settings.json');
  fs.writeFileSync(settings, '{}');
  await s.open();
  assert.equal(s.view().damaged, true);
  assert.equal(s.view().retry, false);
  assert.equal(s.view().canUse, false);
  assert.equal(s.ready, false);
  assert.equal(fs.readFileSync(s.file, 'utf8'), '{"id":null}');
  s.preview(drive);
  await s.confirm();
  assert.ok(s.ready, s.error);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{}');
  const previous = fs.readdirSync(profile).find((f) => f.startsWith('os-storage.json.invalid-'));
  assert.equal(fs.readFileSync(path.join(profile, previous), 'utf8'), '{"id":null}');
});

test('existing disks and developer caches keep their paths without a first-run migration', async (t) => {
  const { root, profile, drive, setup } = fixture(t);
  env(t, { FASTCOMPUTE_OS_STORAGE: null, FASTCOMPUTE_IMAGES: drive, FASTCOMPUTE_DOWNLOADS: path.join(drive, 'source') });
  const dev = setup();
  await dev.open({ devPaths: true });
  assert.equal(dev.ready, true);
  assert.equal(dev.folder, null);
  assert.equal(path.dirname(ubuntu.imagePath('ubuntu2604')), drive);
  assert.equal(paths.downloadsDir(), path.join(drive, 'source'));
  const legacy = new Profile({ root });
  const overlay = path.join(legacy.folder('vms'), 'previous.qcow2');
  fs.writeFileSync(overlay, 'existing');
  const installed = setup();
  await installed.open();
  assert.equal(installed.ready, true);
  assert.equal(installed.folder, null);
  assert.equal(fs.existsSync(installed.file), false);
  assert.equal(new Profile({ root }).path('vms'), path.join(profile, 'vms'));
  assert.equal(fs.readFileSync(overlay, 'utf8'), 'existing');
});

test('Ubuntu, downloads, rental disks and backups follow the choice; Alpine, accounts and shared files stay separate', async (t) => {
  const { root, profile, drive } = fixture(t);
  const bundled = path.join(root, 'bundled');
  env(t, { FASTCOMPUTE_OS_STORAGE: drive, FASTCOMPUTE_IMAGES: bundled, FASTCOMPUTE_VENDOR: path.join(root, 'vendor') });
  const p = new Profile({ root });
  assert.equal(path.dirname(alpine.imagePath()), bundled);
  assert.equal(path.dirname(paths.alpineImage()), path.join(root, 'vendor', 'downloads'));
  assert.equal(paths.downloadsDir(), path.join(drive, 'downloads'));
  assert.equal(path.dirname(ubuntu.imagePath('ubuntu2604')), path.join(drive, 'images'));
  assert.equal(path.dirname(desktop.workDir('ubuntu2604-desktop')), path.join(drive, 'images'));
  assert.equal(path.dirname(desktop.imagePath('ubuntu2604-desktop')), path.join(drive, 'images'));
  for (const name of ['vms', 'vm-backups', 'vm-backups-out']) {
    assert.equal(p.folder(name, 'rental'), path.join(drive, name, 'rental'));
  }
  const s = p.loadSettings();
  assert.equal(s.sharing.storage.enabled, false);
  assert.equal(s.sharing.minipc.enabled, false);
  assert.equal(s.sharing.storage.folder, path.join(profile, 'shared-storage'));
  const chosen = path.join(root, 'locked files');
  p.updateSettings({ sharing: { storage: { folder: chosen } } });
  await p.unlockSecrets(null);
  assert.ok(fs.existsSync(path.join(profile, 'settings.json')));
  assert.ok(fs.existsSync(path.join(profile, 'master.key')));
  assert.equal(new Profile({ root }).loadSettings().sharing.storage.folder, chosen);
  assert.equal(fs.existsSync(path.join(drive, 'shared-storage')), false);
});
