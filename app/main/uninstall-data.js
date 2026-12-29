'use strict';
// Only the installed guard calls uninstall(). There is no IPC or control-server erase command.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkLocalFolder, readChoice, checkStorageMarker } = require('./os-storage');
const { isRentalId } = require('../../engine/storage/host-store');
const { MAX_CHUNK, sha256hex } = require('../../engine/storage/protocol');

const OWNER = '.fastcompute-install';
const PROFILE = /^[a-zA-Z0-9_-]{1,40}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const IMAGE = /^fc-(?:base|ubuntu(?:2604|2610)?(?:-desktop|-srv|-gpu)?)-v\d+\.(?:(?:qcow2|json)(?:\.tmp)?|verified\.json|checked\.json(?:\.\d+\.tmp)?|(?:build|install)\.log)$/;
const GPU_IMAGE = /^fc-ubuntu(?:2604|2610)-gpu-v\d+(?:\.(?:build|downloads|old))?$/; // folders only FastCompute makes (engine/vm/gpu-image.js)
const BUILD = /^fc-(?:base|ubuntu(?:2604|2610)?(?:-desktop|-srv)?)-v\d+\.build$/;
const BUILD_FILE = /^(?:root\.qcow2|install(?:ed)?\.qcow2|installed\.json|(?:cidata|fcbuild)\.img|(?:serial(?:\.net)?|install)\.log(?:\.previous)?|installer-screen\.png|vmlinuz|initrd)$/;
const DOWNLOAD = /^(?:ubuntu-26\.(?:04|10)(?:\.\d+)?-desktop-amd64\.iso|ubuntu-(?:24\.04|26\.04|26\.10)-server-cloudimg-amd64\.img|alpine-3\.24\.4-x86_64-tiny-r0\.qcow2)(?:\.part(?:\.(?:json|\d+))?|\.joining|\.verified\.json|\.sha256\.json|\.sha512)?$/;
const VM_FILE = /^(?:minipc\.json(?:\.\d+\.tmp)?|root\.qcow2|data\.qcow2(?:\.tmp)?|swap\.qcow2|(?:root|data|swap)(?:\.new)?\.vhdx|seed(?:\.new)?\.(?:img|vhd)|qemu\.pid|serial(?:\.prev)?\.log|hostkey\.pin)$/;
// computer-<user id>.json: only versions before V0.0.1.7 wrote it
const PROFILE_FILE = /^(?:(?:settings|control|gpu-stops|gpu-pc(?:-(?:running|hung))?|avatar|(?:cart|inbox|warnings|avatar|computer)-[\w-]+)\.json|master\.key(?:\.unreadable-\d+)?)(?:\.\d+\.tmp)?$/;
const SECRET = /^(?:accounts|session|supabase-auth|onion-key|(?:identity|rental|storage)-[\w-]+)\.bin(?:\.tmp)?$/;
const RECORD = /^(?:os-storage(?:\.backup)?|storage-index)\.json(?:\.\d+\.tmp|\.invalid-[0-9a-f]{32})?$/;
const UPDATE = /^(?:(?:last-version|later|pending|dismissed-notices)\.json|FastCompute-Setup-V[\d.]+\.exe(?:\.part)?)$/i;

const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const same = (a, b) => path.relative(a, b) === '';
const key = (file) => process.platform === 'win32' ? file.toLowerCase() : file;

function directory(dir) {
  const s = stat(dir);
  if (!s) return false;
  if (!s.isDirectory() || s.isSymbolicLink() || !same(fs.realpathSync.native(dir), dir)) throw new Error(`Unsafe directory: ${dir}`);
  return true;
}

function read(file) {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.isSymbolicLink() || s.size > 8 * 1024 * 1024) throw new Error(`Invalid record: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

// A development profile, or one opened by a different install, is not ours to remove.
function recordInstallation(profile, install) {
  checkLocalFolder(profile);
  const file = path.join(profile, OWNER);
  if (!stat(file)) fs.writeFileSync(file, fs.realpathSync.native(install), { flag: 'wx' });
}

function removeEmpty(dir) {
  if (directory(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

// Windows needs a few seconds to let go of a GPU PC's disks after the app that ran it was closed.
let lockedUntil = 0;
function unlink(file) {
  for (;;) {
    try {
      return fs.unlinkSync(file);
    } catch (err) {
      if (!['EBUSY', 'EPERM'].includes(err.code) || Date.now() >= lockedUntil) throw err;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}

// Never recursively remove a chosen directory. Even in a marked OS folder a user
// can put other files alongside our disks. Descend only into recognized subfolders.
function clean(dir, matches, subfolder) {
  if (!directory(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (subfolder) subfolder(file, entry.name);
    } else if (entry.isFile() && matches(entry.name, file)) {
      const s = fs.lstatSync(file);
      if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw new Error(`Unsafe file: ${file}`);
      unlink(file);
    }
  }
  removeEmpty(dir);
}

function privateCache(dir) {
  clean(dir, () => true, (child, name) => {
    if (name.toLowerCase() !== 'fastcompute os') privateCache(child);
  });
}

function electron(dir) {
  const files = /^(?:Local State|Preferences|Secure Preferences|Last Version|Visited Links|DIPS|TransportSecurity|SharedStorage|Network Persistent State|Cookies|Trust Tokens|Safe Browsing Cookies|QuotaManager|Web Data|History|Favicons|Login Data|declarative_performance_observer\.db)(?:-journal|-wal|-shm)?$/;
  const folders = /^(?:blob_storage|Cache|Code Cache|Crashpad|DawnGraphiteCache|DawnWebGPUCache|DawnCache|GPUCache|GPUPersistentCache|Extension State|IndexedDB|Local Storage|Network|Session Storage|Service Worker|Shared Dictionary|shared_proto_db|WebStorage|File System|VideoDecodeStats|ShaderCache|GrShaderCache|GraphiteDawnCache)$/;
  clean(dir, (name) => name === 'lockfile' || files.test(name), (child, name) => {
    if (folders.test(name)) privateCache(child);
  });
}

function images(dir) {
  clean(dir, (name) => IMAGE.test(name), (child, name) => {
    if (BUILD.test(name)) clean(child, (f) => BUILD_FILE.test(f));
    else if (GPU_IMAGE.test(name)) privateCache(child);
  });
}

function disks(dir) {
  clean(path.join(dir, 'vms'), (name) => UUID.test(name.match(/^(.+)\.json(?:\.\d+\.tmp)?$/)?.[1]),
    (child, id) => {
      if (!isRentalId(id) || !directory(child)) return;
      const meta = read(path.join(child, 'minipc.json'));
      if (meta !== null && JSON.parse(meta)?.id !== id) throw new Error(`Different rental: ${id}`);
      if (meta !== null || UUID.test(id)) clean(child, (f) => VM_FILE.test(f));
    });
  clean(path.join(dir, 'vm-backups'), () => false, (child, id) => {
    if (UUID.test(id)) clean(child, (f) => /^(?:data\.qcow2(?:\.part)?|backup\.json(?:\.\d+\.tmp)?)$/.test(f));
  });
  clean(path.join(dir, 'vm-backups-out'), (f) => UUID.test(f.match(/^(.+)\.qcow2(?:\.part)?$/)?.[1]));
}

function removeOs(choice) {
  const { folder } = choice;
  const marker = checkStorageMarker(choice);
  disks(folder);
  images(path.join(folder, 'images'));
  clean(path.join(folder, 'downloads'), (f) => DOWNLOAD.test(f));
  fs.unlinkSync(marker);
  removeEmpty(folder);
}

// The shared-files picker chooses a *parent*, not an empty app folder. An
// index entry alone does not prove ownership of a file under that parent.
function removeChunks(dir) {
  clean(dir, () => false, (child, prefix) => {
    if (!/^[0-9a-f]{2}$/.test(prefix)) return;
    clean(child, (name, file) => {
      const hash = /^([0-9a-f]{64})\.blob(?:\.[0-9a-f]{12}\.tmp)?$/.exec(name)?.[1];
      if (!hash || !hash.startsWith(prefix)) return false;
      const size = fs.lstatSync(file).size;
      return size > 0 && size <= MAX_CHUNK && sha256hex(fs.readFileSync(file)) === hash;
    });
  });
}

function cleanProfile(dir) {
  disks(dir);
  clean(path.join(dir, 'secrets'), (name) => SECRET.test(name));
  clean(path.join(dir, 'keys'), (name) => /^renter-[\w-]+$/.test(name));
  clean(path.join(dir, 'tor'), (name) => /^(?:torrc(?:-defaults)?|control-port\.txt|control_auth_cookie|lock|state|cached-(?:certs|consensus|descriptors|microdesc-consensus|microdescs|extrainfo)(?:\.new)?|unparseable-desc)$/.test(name));
  removeEmpty(path.join(dir, 'shared-storage'));
  clean(dir, (f) => PROFILE_FILE.test(f) || RECORD.test(f) || f === OWNER);
}

function cleanCommon(root) {
  clean(path.join(root, 'updates'), (name) => UPDATE.test(name));
  clean(path.join(root, 'bin'), (name) => name === 'fc.cmd');
  clean(path.join(root, 'hotfix'), (name) => /^(?:state|notice-seen)\.json(?:\.tmp)?$/.test(name), (child, name) => {
    if (['backup', 'staged', 'signed'].includes(name)) {
      clean(child, () => false, (dir, version) => { if (/^\d+$/.test(version)) privateCache(dir); });
    }
  });
  const hub = path.join(root, 'hub-local');
  if (directory(hub)) {
    clean(path.join(hub, 'db'), (name) => /^(?:PG_VERSION|pg_(?:hba|hosts|ident)\.conf|postgresql(?:\.auto)?\.conf|postmaster\.(?:opts|pid))$/.test(name),
      (child, name) => { if (/^(?:base|global|pg_[a-z_]+)$/.test(name)) privateCache(child); });
    removeEmpty(hub);
  }
  clean(root, (name) => ['config.json', 'accel-probe.json', 'pc-id'].includes(name));
}

function cleanup({ root, install, localDrives, activePids }) {
  const issues = [];
  const attempt = (fn) => {
    try { fn(); } catch (err) { issues.push(err.message); }
  };
  const owned = new Set();
  const os = new Map();
  const chunks = new Map();
  const profiles = path.join(root, 'profiles');
  const hasData = directory(root);
  const dev = hasData && !!stat(path.join(root, 'dev'));
  let shared = dev;
  let busy = false;

  function local(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || path.resolve(dir) !== dir ||
        !localDrives.has(key(path.parse(dir).root))) {
      throw new Error('Cannot verify a local storage directory');
    }
    return checkLocalFolder(dir);
  }
  function claim(map, dir, ours, choice) {
    const previous = map.get(key(dir));
    const exclusive = ours && (!previous || (previous.exclusive && previous.choice?.id === choice?.id));
    map.set(key(dir), { dir, exclusive, choice });
  }

  // Collect *all* references before unlinking any records, including records
  // from profiles not being uninstalled. Ambiguous references protect the data.
  if (hasData && directory(profiles)) {
    for (const name of fs.readdirSync(profiles)) {
      if (!PROFILE.test(name)) continue;
      const dir = path.join(profiles, name);
      if (!directory(dir)) continue;
      const owner = read(path.join(dir, OWNER));
      const ours = owner === null ? name === 'default' && !dev : key(owner) === key(install);
      if (ours) owned.add(name);
      else shared = true;
      attempt(() => {
        const control = read(path.join(dir, 'control.json'));
        if (ours && control && activePids.has(JSON.parse(control).pid)) busy = true;
        const primary = readChoice(path.join(dir, 'os-storage.json'));
        const backup = readChoice(path.join(dir, 'os-storage.backup.json'));
        if (primary && backup && (key(primary.folder) !== key(backup.folder) || primary.id !== backup.id)) {
          throw new Error('Conflicting OS storage records');
        }
        const choice = primary || backup;
        if (choice) claim(os, local(choice.folder), ours, choice);
      });
      attempt(() => {
        const index = read(path.join(dir, 'storage-index.json'));
        if (index === null) return;
        const saved = JSON.parse(index);
        if (saved?.v !== 1 || !saved.rentals || typeof saved.rentals !== 'object' || Array.isArray(saved.rentals)) {
          throw new Error('Invalid shared storage index');
        }
        for (const [id, rec] of Object.entries(saved.rentals)) {
          if (!isRentalId(id)) throw new Error('Invalid storage rental');
          claim(chunks, path.join(local(rec?.folder), id), ours);
        }
      });
    }
  }
  if (busy) return { busy, issues };
  lockedUntil = Date.now() + 10000;
  if (!issues.length) {
    for (const ref of os.values()) if (ref.exclusive) attempt(() => removeOs(ref.choice));
    for (const ref of chunks.values()) if (ref.exclusive) attempt(() => removeChunks(ref.dir));
  }
  for (const name of owned) {
    attempt(() => cleanProfile(path.join(profiles, name)));
    attempt(() => electron(path.join(root, 'electron', name)));
  }
  if (hasData) {
    attempt(() => removeEmpty(profiles));
    attempt(() => removeEmpty(path.join(root, 'electron')));
    attempt(() => clean(path.join(root, 'logs'), (f) => {
      const profile = /^(.*)\.log(?:\.old)?$/.exec(f)?.[1];
      return owned.has(profile) || (!shared && (profile === 'tamper-lock' || profile === 'default'));
    }));
    if (!shared) attempt(() => cleanCommon(root));
  }
  // Older releases downloaded Ubuntu into the installation rather than the chosen folder.
  for (const dir of shared || !hasData ? [install] : [root, install]) {
    attempt(() => images(path.join(dir, 'images')));
    const vendor = path.join(dir, 'vendor');
    attempt(() => {
      if (directory(vendor)) {
        clean(path.join(vendor, 'downloads'), (f) => DOWNLOAD.test(f));
        removeEmpty(vendor);
      }
    });
  }
  if (hasData) attempt(() => removeEmpty(root));
  return { busy, issues };
}

function uninstall({ install, root, manifest }) {
  // A command-line switch by itself must never erase anything. Inno holds
  // this build's mutex only after the user confirms removal.
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const status = JSON.parse(execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $lock = [Threading.Mutex]::OpenExisting($env:FC_UNINSTALL_MUTEX)
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $running = @(Get-Process | Where-Object { $_.ProcessName -in 'FastCompute','tor','qemu-system-x86_64','qemu-img' })
    ConvertTo-Json -Compress -InputObject @{
      local = [Environment]::GetFolderPath('LocalApplicationData')
      drives = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in 'Fixed','Removable' -and $_.IsReady } | ForEach-Object Name)
      running = @($running | Select-Object Id,Path)
    }`], { env: { ...process.env, FC_UNINSTALL_MUTEX: manifest.uninstallMutex }, encoding: 'utf8', windowsHide: true, timeout: 15000 }));
  const id = manifest.candidate?.id;
  const label = id ? `FastCompute Candidate ${id.slice(0, 8)}` : 'FastCompute';
  const expected = id ? path.join(status.local, 'FastCompute-Candidates', id, 'FastCompute') : path.join(status.local, 'FastCompute');
  if (!same(install, path.join(status.local, 'Programs', label)) || !same(root, expected) || !directory(install)) {
    throw new Error('Not this installation');
  }
  const active = status.running.filter((p) => p.Id !== process.pid);
  if (active.some((p) => p.Path && key(p.Path).startsWith(key(install) + path.sep))) return 2;
  const result = cleanup({ install, root, localDrives: new Set(status.drives.map(key)), activePids: new Set(active.map((p) => p.Id)) });
  if (result.busy) return 2;
  if (id) removeEmpty(path.dirname(root));
  if (result.issues.length) {
    console.error('Uninstall skipped files:', result.issues);
    return 3;
  }
  return 0;
}

module.exports = { recordInstallation, cleanup, uninstall };
