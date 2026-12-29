'use strict';
// First desktop start only. A rental disk can refer to its original base image by absolute path:
// never move a profile's disks or start a second set when a drive is unplugged.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { writeJson } = require('../../engine/util');
const { powershell } = require('../../engine/winutil');

const FOLDER = 'FastCompute OS';
const MARKER = '.fastcompute-storage';
const MIN_BYTES = 6e9; // first light Ubuntu setup; the ISO builder checks its own larger requirement
const RECONNECT = 'Reconnect the drive with your FastCompute files and try again. Your disks have not been moved.';
const DAMAGED = 'The saved location is damaged. Browse to a new location to start with empty disks. Your old files will stay where they are.';

function checkLocalFolder(folder) {
  if (!path.isAbsolute(folder) || /^[/\\]{2}/.test(folder) || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(folder))) {
    throw new Error('Choose a folder on a local drive.');
  }
  // An 8.3 alias can differ from realpath even without a link. Check each directory itself.
  for (let p = path.resolve(folder); ; p = path.dirname(p)) {
    const stat = fs.lstatSync(p);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Choose a local folder, not a shortcut or linked folder.');
    if (path.dirname(p) === p) break;
  }
  const real = fs.realpathSync.native(folder);
  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const sync = process.env[key];
    if (!sync) continue;
    const rel = path.relative(fs.existsSync(sync) ? fs.realpathSync.native(sync) : sync, real);
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
      throw new Error('Pick a folder outside OneDrive so it does not sync your disks.');
    }
  }
  return real;
}

async function driveOwner(folder) {
  if (process.platform !== 'win32') return null;
  // Only the checked drive letter enters the script, never a user-supplied path.
  const result = await powershell(`$ErrorActionPreference = 'Stop'
    $d = [System.IO.DriveInfo]::new('${folder[0]}:\\')
    if ($d.DriveType -in 'Fixed', 'Removable' -and $d.DriveFormat -eq 'NTFS') {
      [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    }`, 8000);
  if (!/^S-1-[0-9-]+$/.test(result)) throw new Error('Choose a local NTFS drive for your Ubuntu disks.');
  return result;
}

function freeSpace(folder) {
  const { bavail, bsize } = fs.statfsSync(folder);
  return Math.floor(bavail * bsize / 1e9);
}

function readChoice(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw new Error('Not a regular OS storage record');
  const text = fs.readFileSync(file, 'utf8');
  const choice = JSON.parse(text);
  if (typeof choice?.folder !== 'string' || !path.isAbsolute(choice.folder) || path.basename(choice.folder) !== FOLDER
    || typeof choice.id !== 'string' || !/^[0-9a-f]{32}$/.test(choice.id)) {
    throw new SyntaxError('Invalid OS storage record');
  }
  return choice;
}

function checkStorageMarker({ folder, id }) {
  const marker = path.join(folder, MARKER);
  const stat = fs.lstatSync(marker);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== id.length || fs.readFileSync(marker, 'utf8') !== id) {
    throw new Error('Different OS storage folder');
  }
  for (const name of ['images', 'downloads', 'vms', 'vm-backups', 'vm-backups-out']) {
    const entry = fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false });
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error(`Invalid ${name} directory`);
  }
  return marker;
}

class OsStorage {
  constructor(profileDir, log = () => {}) {
    this.profileDir = profileDir;
    this.file = path.join(profileDir, 'os-storage.json');
    this.backup = path.join(profileDir, 'os-storage.backup.json');
    this.log = log;
    this.folder = null;
    this.ready = false;
    this.saved = false;
    this.damaged = false;
    this.readFailed = false;
  }

  // A missing or truncated settings file must not make a returning host look like a legacy install.
  readSaved() {
    for (const file of [this.file, this.backup]) {
      try {
        const record = readChoice(file);
        if (record) return record;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        this.log(`OS storage: invalid ${path.basename(file)}`);
        this.damaged = true;
      }
    }
    return null;
  }

  async open({ devPaths = false } = {}) {
    this.ready = false;
    this.error = null;
    this.damaged = false;
    this.readFailed = false;
    try {
      fs.mkdirSync(this.profileDir, { recursive: true });
      const record = this.readSaved();
      if (!record) {
        if (this.saved) throw new Error('Missing OS storage record');
        this.folder = null;
        if (this.damaged) {
          this.error = DAMAGED;
          return;
        }
        const previous = ['master.key', 'settings.json', 'vms', 'vm-backups', 'vm-backups-out', 'storage-index.json'];
        if (devPaths || previous.some((name) => fs.existsSync(path.join(this.profileDir, name)))) {
          this.ready = true; // existing install or explicitly configured test cache: keep its original layout
          return;
        }
        this.preview(this.profileDir);
        return;
      }
      this.saved = true;
      this.damaged = false;
      const { folder } = record;
      this.folder = folder;
      checkLocalFolder(folder);
      await driveOwner(folder);
      checkStorageMarker(record);
      const probe = path.join(folder, `.write-${crypto.randomUUID()}`);
      fs.writeFileSync(probe, '', { flag: 'wx' });
      fs.unlinkSync(probe);
      this.ready = true;
    } catch (err) {
      this.log(`OS storage: ${err.message}`);
      this.error = this.saved ? RECONNECT : 'FastCompute cannot read its settings. Check the folder permissions and try again.';
      this.readFailed = !this.saved; // do not offer to overwrite settings we could not read
    }
  }

  preview(parent) {
    if (this.saved || this.readFailed || this.ready) return;
    this.folder = path.join(parent, FOLDER);
    this.freeGb = null;
    this.error = null;
    try {
      parent = checkLocalFolder(parent);
      this.folder = path.join(parent, FOLDER);
      if (fs.lstatSync(this.folder, { throwIfNoEntry: false }) || fs.existsSync(path.join(parent, MARKER))) {
        this.error = `A "${FOLDER}" folder already exists here. Browse to a different folder to keep those files safe.`;
        return;
      }
      this.freeGb = freeSpace(parent);
      if (this.freeGb < MIN_BYTES / 1e9) this.error = 'Pick a drive with at least 6 GB free for the first Ubuntu setup.';
    } catch (err) {
      this.log(`OS storage: ${err.message}`);
      this.error = err.code ? 'Cannot use this folder. Check the drive or choose another folder.' : err.message;
    }
  }

  async confirm() {
    if (this.ready) return;
    if (this.saved || this.readFailed || !this.folder) return this.open();
    const parent = path.dirname(this.folder);
    this.preview(parent);
    if (this.error) return;
    const folder = this.folder;
    const marker = path.join(folder, MARKER);
    let created = false;
    let marked = false;
    let backedUp = false;
    try {
      const owner = await driveOwner(parent);
      checkLocalFolder(parent);
      fs.mkdirSync(folder, { mode: 0o700 });
      created = true;
      if (owner) {
        const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
        await promisify(execFile)(icacls, [folder, '/inheritance:r', '/grant:r', `*${owner}:(OI)(CI)F`, '/L', '/Q'],
          { windowsHide: true, timeout: 8000 });
      }
      checkLocalFolder(folder);
      const id = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(marker, id, { flag: 'wx' });
      marked = true;
      if (this.damaged) {
        for (const file of [this.file, this.backup]) {
          if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.invalid-${id}`, fs.constants.COPYFILE_EXCL);
        }
      }
      writeJson(this.backup, { folder, id });
      backedUp = true;
      writeJson(this.file, { folder, id });
      this.damaged = false;
      this.saved = true;
      this.ready = true;
    } catch (err) {
      this.log(`OS storage: ${err.message}`);
      this.error = err.message.startsWith('Choose a local NTFS') ? err.message
        : 'Cannot save files here. Choose a folder where you can create and edit files.';
      try {
        if (backedUp) fs.unlinkSync(this.backup);
        if (marked) fs.unlinkSync(marker);
        if (created) fs.rmdirSync(folder); // only our own new, empty directory
      } catch (cleanup) {
        this.log(`OS storage cleanup: ${cleanup.message}`);
      }
    }
  }

  view() {
    const retry = this.saved || this.readFailed;
    return {
      ready: this.ready, folder: this.folder, saved: this.saved, damaged: this.damaged, freeGb: this.freeGb, error: this.error,
      retry, canUse: retry || (this.freeGb != null && this.freeGb >= MIN_BYTES / 1e9),
    };
  }
}

module.exports = { OsStorage, checkLocalFolder, readChoice, checkStorageMarker };
