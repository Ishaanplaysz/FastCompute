'use strict';
// A mini-PC's extra disk: a storage rental "Give my rented PC more space" keeps it in its own folder
// (engine/storage/host-store.js giveSpace). The renter's app encrypts it from inside the mini-PC (guest/fc-extra) with a
// key this PC never gets.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const lowrights = require('./lowrights');
const qemu = require('./qemu');

const fsp = fs.promises;
const MIB = 2 ** 20;

// A completely full disk file (qcow2 adds its own lists, about 0.02%) still fits in the GB the renter pays for.
const diskBytes = (gb) => Math.floor((Number(gb) * 1e9 * 0.999) / MIB) * MIB;

/** Before every start: QEMU may write this disk (and nothing else there), and it is a plain disk of its own. */
async function checkExtraDisk(file, log = () => {}) {
  if (await lowrights.prepareFolder(path.dirname(file), log)) await lowrights.labelFile(file, 'Low');
  qemu.checkStandaloneQcow2(file);
}

/** Makes the disk (empty). One that is already there is never touched: the renter's files can be on it. */
async function makeExtraDisk({ file, gb, log = () => {} }) {
  if (fs.existsSync(file)) return;
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  await lowrights.prepareFolder(dir, log);
  const tmp = `${file}.tmp`;
  await fsp.rm(tmp, { force: true });
  await qemu.qemuImg(['create', '-q', '-f', 'qcow2', tmp, String(diskBytes(gb))]);
  await fsp.rename(tmp, file);
  await checkExtraDisk(file, log);
}

/** Throws when this folder can't hold one (a USB stick without Windows rights can't lock QEMU away from the rest). */
async function tryFolder(folder, log = () => {}) {
  const dir = path.join(folder, `fc-try-${crypto.randomBytes(6).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    await lowrights.prepareFolder(dir, log);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { diskBytes, checkExtraDisk, makeExtraDisk, tryFolder };
