'use strict';
// Host side of FastCompute storage: keeps renters' encrypted chunks in the shared folder.
//
// Layout: <folder>\<rentalId>\<id[0..1]>\<id>.blob, one file per chunk, named by the SHA-256 of
// its bytes. Blobs are opaque ciphertext: they are never opened, parsed or executed here, only
// hashed (to check the name), written, read back and deleted. Each rental has its own quota.
// indexFile (JSON in the profile) remembers which folder each rental uses, so choosing a new
// shared folder later only affects new rentals.
// A rental "Give my rented PC more space" (use: 'os') takes no files: its folder holds one virtual disk for one mini-PC
// of the same renter (engine/vm/extra-disk.js).
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('../util');
const { VERSION, MAX_CHUNK, MAX_HAS, isChunkId, sha256hex, blobCost, hostError, serve } = require('./protocol');
const { retry, fileSize, writeFileAtomic } = require('./fsutil');

const fsp = fs.promises;
const RENTAL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i; // reserved by Windows, can't be folder names
const BLOB_NAME = /^[0-9a-f]{64}\.blob$/;
const PREFIX = /^[0-9a-f]{2}$/;
const SPACE_DISK = 'extra.qcow2';

const isRentalId = (s) => typeof s === 'string' && RENTAL_ID.test(s) && !DEVICE_NAME.test(s);

function checkRentalId(id) {
  if (!isRentalId(id)) throw new Error('bad rental id');
}

function chunkId(s) {
  if (!isChunkId(s)) throw hostError('BAD_ID', 'invalid chunk id');
  return s;
}

// Bytes counted against the quota for the chunks in one rental folder.
// Leftover temp files from a crash are removed on the way.
function scanSync(dir) {
  let used = 0;
  let prefixes;
  try {
    prefixes = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  for (const p of prefixes) {
    if (!p.isDirectory() || !PREFIX.test(p.name)) continue;
    const sub = path.join(dir, p.name);
    for (const f of fs.readdirSync(sub, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      const file = path.join(sub, f.name);
      if (BLOB_NAME.test(f.name)) used += blobCost(fs.statSync(file).size);
      else if (f.name.endsWith('.tmp')) fs.rmSync(file, { force: true });
    }
  }
  return used;
}

class HostStore {
  constructor({ indexFile, folder, log = () => {} } = {}) {
    if (!indexFile) throw new Error('HostStore needs an index file');
    this.indexFile = indexFile;
    this.folder = folder ? path.resolve(String(folder)) : null;
    this.log = log;
    this.index = this.loadIndex();
    this.live = new Map(); // rentalId -> { dir, used, busy, sessions, deleted }
  }

  loadIndex() {
    const raw = readJson(this.indexFile, null);
    const index = { v: 1, rentals: {} };
    const rentals = raw && raw.rentals && typeof raw.rentals === 'object' ? raw.rentals : {};
    for (const [id, rec] of Object.entries(rentals)) {
      if (isRentalId(id) && rec && typeof rec.folder === 'string' && path.isAbsolute(rec.folder)) {
        index.rentals[id] = { folder: rec.folder, since: rec.since || null, ...(rec.use === 'os' ? { use: 'os', pc: rec.pc } : {}) };
      }
    }
    return index;
  }

  saveIndex() {
    writeJson(this.indexFile, this.index);
  }

  // New rentals keep their chunks here; existing rentals stay where they are.
  setFolder(folder) {
    this.folder = folder ? path.resolve(String(folder)) : null;
  }

  // Ids of every rental that has (or had) a folder on this PC.
  rentals() {
    return Object.keys(this.index.rentals);
  }

  // The virtual disk of a rental that gives a mini-PC more space (null: the rental keeps files).
  spaceDisk(rentalId) {
    const rec = this.index.rentals[rentalId];
    return rec?.use === 'os' ? path.join(rec.folder, rentalId, SPACE_DISK) : null;
  }

  // The rentals that give this mini-PC (pc: its rental id) more space.
  spacesOf(pc) {
    return this.rentals().filter((id) => this.index.rentals[id].use === 'os' && this.index.rentals[id].pc === pc);
  }

  // From now on this rental gives a mini-PC more space and takes no files. Returns where its disk goes. Only for a
  // rental without files, and for one mini-PC.
  giveSpace(rentalId, pc) {
    checkRentalId(rentalId);
    checkRentalId(pc);
    const r = this.open(rentalId);
    const rec = this.index.rentals[rentalId];
    if (rec.use === 'os') {
      if (rec.pc !== pc) throw hostError('OTHER_PC', 'this storage already gives another PC more space');
    } else {
      if (r.deleted) throw hostError('GONE', 'this storage rental has ended');
      if (r.used > 0 || r.busy.size > 0) throw hostError('HAS_FILES', 'this storage already has files in it');
      Object.assign(rec, { use: 'os', pc });
      this.saveIndex();
    }
    return this.spaceDisk(rentalId);
  }

  usedBytes(rentalId) {
    if (!isRentalId(rentalId) || !this.index.rentals[rentalId]) return 0;
    const disk = this.spaceDisk(rentalId);
    if (disk) return fs.statSync(disk, { throwIfNoEntry: false })?.size || 0;
    try {
      return this.open(rentalId).used;
    } catch (e) {
      this.log(`can't read the folder of a rental: ${e.message}`);
      return 0;
    }
  }

  totalUsedBytes() {
    let total = 0;
    for (const id of this.rentals()) total += this.usedBytes(id);
    return total;
  }

  // Live state of one rental. The first time, its record is created and its folder measured.
  open(rentalId) {
    let r = this.live.get(rentalId);
    if (r) return r;
    let rec = this.index.rentals[rentalId];
    if (!rec) {
      if (!this.folder) throw new Error('no shared storage folder has been chosen');
      rec = { folder: this.folder, since: new Date().toISOString() };
      this.index.rentals[rentalId] = rec;
      this.saveIndex();
    }
    const dir = path.join(rec.folder, rentalId);
    r = { id: rentalId, dir, used: scanSync(dir), busy: new Map(), sessions: new Set(), deleted: false };
    this.live.set(rentalId, r);
    return r;
  }

  // Serves one tunnel of a rental until it closes.
  async handle(stream, { rentalId, quotaBytes } = {}) {
    let r;
    try {
      checkRentalId(rentalId);
      if (!Number.isFinite(Number(quotaBytes)) || Number(quotaBytes) < 0) throw new Error('bad storage quota');
      r = this.open(rentalId);
    } catch (e) {
      stream.destroy();
      throw e;
    }
    const quota = Number(quotaBytes);
    r.sessions.add(stream);
    try {
      await serve(stream, (header, payload) => this.request(r, quota, header, payload), { log: this.log });
    } finally {
      r.sessions.delete(stream);
    }
  }

  async request(r, quota, h, payload) {
    if (r.deleted) throw hostError('GONE', 'this storage rental has ended');
    if (h.op !== 'put' && h.op !== 'has' && payload.length) throw hostError('BAD_REQUEST', 'unexpected data');
    switch (h.op) {
      case 'put': return this.put(r, quota, chunkId(h.chunk), payload);
      case 'get': return this.get(r, chunkId(h.chunk));
      case 'has': return this.has(r, payload);
      case 'del': return this.del(r, chunkId(h.chunk));
      case 'stat': return { header: { v: VERSION, used: r.used, quota } };
      default: throw hostError('BAD_OP', 'unknown request');
    }
  }

  blobPath(r, id) {
    return path.join(r.dir, id.slice(0, 2), `${id}.blob`);
  }

  ioError(e) {
    if (e.expose) return e;
    if (e.code === 'ENOSPC') return hostError('NO_SPACE', "the host's disk is full");
    this.log(`disk error: ${e.message}`);
    return hostError('IO', 'the host could not use its disk');
  }

  // Runs fn alone for this chunk id (two tunnels of one rental may touch the same chunk).
  async exclusive(r, id, fn) {
    while (r.busy.has(id)) await r.busy.get(id).catch(() => {});
    const task = fn();
    r.busy.set(id, task);
    try {
      return await task;
    } finally {
      if (r.busy.get(id) === task) r.busy.delete(id);
    }
  }

  async put(r, quota, id, data) {
    if (this.spaceDisk(r.id)) throw hostError('NO_FILES', 'this storage gives a rented PC more space, so it takes no files');
    if (!data.length) throw hostError('BAD_REQUEST', 'empty chunk');
    if (data.length > MAX_CHUNK) throw hostError('BAD_REQUEST', 'chunk too large');
    if (sha256hex(data) !== id) throw hostError('BAD_HASH', 'chunk id does not match its content');
    return this.exclusive(r, id, async () => {
      const file = this.blobPath(r, id);
      let existing;
      try {
        existing = await fileSize(file);
      } catch (e) {
        throw this.ioError(e);
      }
      if (existing === data.length) return { header: { stored: false } };
      if (r.deleted) throw hostError('GONE', 'this storage rental has ended');
      const before = existing === null ? 0 : blobCost(existing);
      const cost = blobCost(data.length);
      if (r.used - before + cost > quota) {
        throw hostError('QUOTA', `not enough space in this storage rental: ${r.used} of ${quota} bytes used, ${cost} more needed`);
      }
      r.used += cost - before;
      try {
        await writeFileAtomic(file, data);
      } catch (e) {
        r.used -= cost - before;
        throw this.ioError(e);
      }
      return { header: { stored: true } };
    });
  }

  async get(r, id) {
    let data;
    try {
      data = await fsp.readFile(this.blobPath(r, id));
    } catch (e) {
      if (e.code === 'ENOENT') throw hostError('NOT_FOUND', 'chunk not found');
      throw this.ioError(e);
    }
    if (!data.length || data.length > MAX_CHUNK) throw this.ioError(new Error(`blob ${id} has a bad size`));
    return { payload: data };
  }

  async has(r, ids) {
    if (ids.length % 32 !== 0 || ids.length / 32 > MAX_HAS) throw hostError('BAD_REQUEST', 'bad chunk id list');
    const n = ids.length / 32;
    const out = Buffer.alloc(n);
    let next = 0;
    const worker = async () => {
      while (next < n) {
        const i = next++;
        const id = ids.subarray(i * 32, i * 32 + 32).toString('hex');
        if ((await fileSize(this.blobPath(r, id))) !== null) out[i] = 1;
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(32, n) }, worker));
    } catch (e) {
      throw this.ioError(e);
    }
    return { payload: out };
  }

  async del(r, id) {
    return this.exclusive(r, id, async () => {
      const file = this.blobPath(r, id);
      try {
        const size = await fileSize(file);
        if (size === null) return { header: { deleted: false } };
        await retry(() => fsp.unlink(file));
        r.used = Math.max(0, r.used - blobCost(size));
        return { header: { deleted: true } };
      } catch (e) {
        if (e.code === 'ENOENT') return { header: { deleted: false } };
        throw this.ioError(e);
      }
    });
  }

  // The rental ended: close its tunnels and remove its folder with every chunk in it.
  async deleteRental(rentalId) {
    checkRentalId(rentalId);
    const r = this.live.get(rentalId);
    if (r) {
      r.deleted = true;
      for (const s of r.sessions) s.destroy();
      await Promise.allSettled([...r.busy.values()]);
      this.live.delete(rentalId);
    }
    const rec = this.index.rentals[rentalId];
    if (!rec) return false;
    await fsp.rm(path.join(rec.folder, rentalId), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete this.index.rentals[rentalId];
    this.saveIndex();
    return true;
  }

  // Closes every open tunnel (app shutdown).
  close() {
    for (const r of this.live.values()) for (const s of r.sessions) s.destroy();
  }
}

module.exports = { HostStore, isRentalId };
