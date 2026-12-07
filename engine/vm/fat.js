'use strict';
// Builds a small FAT12 disk image (with long file names) entirely in memory.
// Used for the NoCloud "cidata" disk during the base-image build and for the
// read-only per-boot seed disk. Generating the image ourselves avoids QEMU's
// vvfat driver, which would expose a host directory to the emulator.

const SECTOR = 512;
const TOTAL_SECTORS = 4096; // 2 MiB
const RESERVED = 1;
const FATS = 2;
const FAT_SECTORS = 12; // enough for 4096 FAT12 entries
const ROOT_ENTRIES = 512;
const ROOT_SECTORS = (ROOT_ENTRIES * 32) / SECTOR;
const DATA_START = RESERVED + FATS * FAT_SECTORS + ROOT_SECTORS;
const MAX_CLUSTERS = TOTAL_SECTORS - DATA_START; // 1 sector per cluster, < 4085 => FAT12

// Fixed timestamp keeps images reproducible: 2026-01-01 00:00:00.
const FAT_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const FAT_TIME = 0;

function setFat12(fat, n, value) {
  const off = Math.floor((n * 3) / 2);
  if (n & 1) {
    fat[off] = (fat[off] & 0x0f) | ((value << 4) & 0xf0);
    fat[off + 1] = (value >> 4) & 0xff;
  } else {
    fat[off] = value & 0xff;
    fat[off + 1] = (fat[off + 1] & 0xf0) | ((value >> 8) & 0x0f);
  }
}

function shortName(name, index) {
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const ext = (dot > 0 ? name.slice(dot + 1) : '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const tail = `~${index}`;
  const b = (base.slice(0, 8 - tail.length) || 'F') + tail;
  return Buffer.from(b.padEnd(8, ' ') + ext.slice(0, 3).padEnd(3, ' '), 'ascii');
}

function lfnChecksum(short) {
  let sum = 0;
  for (let i = 0; i < 11; i++) sum = ((((sum & 1) << 7) | (sum >> 1)) + short[i]) & 0xff;
  return sum;
}

function writeDirEntry(buf, off, name11, attr, cluster, size) {
  name11.copy(buf, off, 0, 11);
  buf[off + 11] = attr;
  buf.writeUInt16LE(FAT_TIME, off + 14);
  buf.writeUInt16LE(FAT_DATE, off + 16);
  buf.writeUInt16LE(FAT_DATE, off + 18);
  buf.writeUInt16LE(FAT_TIME, off + 22);
  buf.writeUInt16LE(FAT_DATE, off + 24);
  buf.writeUInt16LE(cluster, off + 26);
  buf.writeUInt32LE(size, off + 28);
}

// Returns the LFN entries (in on-disk order) for `name`.
function lfnEntries(name, checksum) {
  const chars = [];
  for (const ch of name) chars.push(ch.charCodeAt(0));
  const count = Math.ceil(chars.length / 13);
  const padded = chars.slice();
  if (padded.length < count * 13) padded.push(0x0000);
  while (padded.length < count * 13) padded.push(0xffff);
  const entries = [];
  for (let seq = count; seq >= 1; seq--) {
    const e = Buffer.alloc(32);
    e[0] = seq | (seq === count ? 0x40 : 0);
    e[11] = 0x0f;
    e[13] = checksum;
    const part = padded.slice((seq - 1) * 13, seq * 13);
    const slots = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
    part.forEach((c, i) => e.writeUInt16LE(c, slots[i]));
    entries.push(e);
  }
  return entries;
}

/**
 * @param {{ label?: string, files: Array<{ name: string, data: Buffer|string }> }} opts
 * @returns {Buffer} raw disk image
 */
function buildFatImage({ label = 'NO NAME', files }) {
  if (!/^[\x20-\x7e]{1,11}$/.test(label)) throw new Error('invalid FAT label');
  const img = Buffer.alloc(TOTAL_SECTORS * SECTOR);

  // Boot sector / BPB.
  img.set([0xeb, 0x3c, 0x90], 0);
  img.write('MSWIN4.1', 3, 'ascii');
  img.writeUInt16LE(SECTOR, 11);
  img[13] = 1; // sectors per cluster
  img.writeUInt16LE(RESERVED, 14);
  img[16] = FATS;
  img.writeUInt16LE(ROOT_ENTRIES, 17);
  img.writeUInt16LE(TOTAL_SECTORS, 19);
  img[21] = 0xf8;
  img.writeUInt16LE(FAT_SECTORS, 22);
  img.writeUInt16LE(32, 24);
  img.writeUInt16LE(64, 26);
  img[36] = 0x80;
  img[38] = 0x29;
  img.writeUInt32LE(0x46430001, 39);
  img.write(label.padEnd(11, ' '), 43, 'ascii');
  img.write('FAT12   ', 54, 'ascii');
  img[510] = 0x55;
  img[511] = 0xaa;

  const fat = Buffer.alloc(FAT_SECTORS * SECTOR);
  setFat12(fat, 0, 0xff8);
  setFat12(fat, 1, 0xfff);

  const root = Buffer.alloc(ROOT_SECTORS * SECTOR);
  let dirOff = 0;
  const pushEntry = (entry) => {
    if (dirOff + 32 > root.length) throw new Error('too many files for seed image');
    entry.copy(root, dirOff);
    dirOff += 32;
  };
  const labelEntry = Buffer.alloc(32);
  writeDirEntry(labelEntry, 0, Buffer.from(label.padEnd(11, ' '), 'ascii'), 0x08, 0, 0);
  pushEntry(labelEntry);

  let nextCluster = 2;
  const seen = new Set();
  files.forEach((file, i) => {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(file.name) || seen.has(file.name.toLowerCase())) {
      throw new Error(`invalid or duplicate file name: ${file.name}`);
    }
    seen.add(file.name.toLowerCase());
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8');
    const clusters = Math.ceil(data.length / SECTOR);
    const first = clusters ? nextCluster : 0;
    if (nextCluster - 2 + clusters > MAX_CLUSTERS) throw new Error('seed image content too large');
    for (let c = 0; c < clusters; c++) {
      const cl = nextCluster + c;
      setFat12(fat, cl, c === clusters - 1 ? 0xfff : cl + 1);
      data.copy(img, (DATA_START + cl - 2) * SECTOR, c * SECTOR, Math.min(data.length, (c + 1) * SECTOR));
    }
    nextCluster += clusters;

    const short = shortName(file.name, i + 1);
    for (const e of lfnEntries(file.name, lfnChecksum(short))) pushEntry(e);
    const entry = Buffer.alloc(32);
    writeDirEntry(entry, 0, short, 0x01 | 0x20, first, data.length); // read-only | archive
    pushEntry(entry);
  });

  for (let f = 0; f < FATS; f++) fat.copy(img, (RESERVED + f * FAT_SECTORS) * SECTOR);
  root.copy(img, (RESERVED + FATS * FAT_SECTORS) * SECTOR);
  return img;
}

module.exports = { buildFatImage };
