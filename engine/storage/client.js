'use strict';
// Renter side of FastCompute storage ("keep my files safe on other computers").
//
// Each file is cut into 4 MiB chunks. Every chunk is encrypted on this PC with AES-256-GCM, using a
// random key per file and the chunk number as nonce; its id is the SHA-256 of the ciphertext.
// Each chunk is stored on EVERY active storage rental (normally 2 hosts = 2 copies). Hosts only ever
// see random-looking blobs: file names, sizes, keys and the chunk lists (the manifest) stay in this
// profile's encrypted vault and never leave the PC.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Connection, MAX_CHUNK, MAX_HAS, isChunkId, sha256hex, blobCost, connError } = require('./protocol');
const { retry } = require('./fsutil');

const fsp = fs.promises;
const CHUNK = 4 * 1024 * 1024;
const TAG = 16;
const WINDOW = 3; // chunks in flight per transfer
const DEL_WINDOW = 16;
const OPEN_TIMEOUT_MS = 3 * 60 * 1000;
const LATE_HOST_MS = 30 * 1000;
const DELETE_WAIT_MS = 20 * 1000;
const IDLE_CLOSE_MS = 2 * 60 * 1000;
const SAVE_DELAY_MS = 2000;
const CHANGE_DELAY_MS = 250;
const FILE_ID = /^[0-9a-f]{32}$/;
const ENDED = new Set(['ended', 'out_of_credit']);
const ANY_HOST = '*'; // trash for every storage rental: the hosts could not be asked yet
const NO_STORAGE = "You don't have any storage yet. Get some storage space first.";
const INTERRUPTED = 'The upload was interrupted. Delete this file and upload it again.';
const UNREACHABLE = 'Could not reach your storage hosts right now. Try again in a few minutes.';

const chunkCount = (size, chunkSize) => Math.max(1, Math.ceil(size / chunkSize));
const plainLength = (size, chunkSize, i) => Math.max(0, Math.min(chunkSize, size - i * chunkSize));

// Bytes the first `count` chunks of a file take on each host (as hosts count them against the quota).
function storedBytes(size, chunkSize, count = Infinity) {
  const n = chunkCount(size, chunkSize);
  const k = Math.min(count, n);
  if (k <= 0) return 0;
  const full = k === n ? n - 1 : k; // only the last chunk of a file can be short
  return full * blobCost(chunkSize + TAG) + (k === n ? blobCost(plainLength(size, chunkSize, n - 1) + TAG) : 0);
}

function nonceFor(index) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(index), 4);
  return n;
}

function seal(key, index, plain) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonceFor(index));
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function unseal(key, index, blob) {
  if (blob.length < TAG) throw new Error('damaged chunk (too short)');
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonceFor(index));
  d.setAuthTag(blob.subarray(blob.length - TAG));
  return Buffer.concat([d.update(blob.subarray(0, blob.length - TAG)), d.final()]);
}

function userError(message, code) {
  const e = new Error(message);
  e.userMessage = message;
  if (code) e.code = code;
  return e;
}

const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(Math.max(0, n) / 1e6).toFixed(1)} MB`);

function spaceError(need, free, what = 'this file needs') {
  return userError(`Not enough space: ${what} ${fmtBytes(need)} but your storage only has ${fmtBytes(free)} free. ` +
    'Delete some files or get more storage.', 'QUOTA');
}

// Text for the UI. Hosts' own words never get here (see protocol.remoteError).
function friendly(e) {
  if (e?.userMessage) return e.userMessage;
  if (e?.code === 'CONN') return UNREACHABLE;
  return e?.message || 'Something went wrong.';
}

const detail = (e) => `${e?.message || e}${e?.detail ? ` (${e.detail})` : ''}`;

// The most useful of several hosts' errors: a space problem beats "unreachable".
function bestError(errors) {
  const list = errors.filter(Boolean);
  return list.find((e) => e.code === 'QUOTA' || e.code === 'NO_SPACE') || list.find((e) => e.code !== 'CONN') ||
    list[0] || userError(UNREACHABLE);
}

function cleanRentals(list) {
  return (Array.isArray(list) ? list : []).filter((r) => r && typeof r.rental_id === 'string' && r.rental_id &&
    (!r.kind || r.kind === 'storage') && !ENDED.has(r.state));
}

const isOnline = (r) => r.host?.online !== false;
const hostName = (r) => (r?.host?.alias ? `host ${r.host.alias}` : `rental ${String(r?.rental_id).slice(0, 8)}`);
const quotaBytes = (r) => (Number(r.spec?.gb) || 0) * 1e9;

// Runs fn over items with at most `limit` running at once; stops at the first failure.
async function runLimited(items, limit, fn) {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        await fn(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function hasChunks(conn, ids) {
  const present = new Set();
  const batches = [];
  for (let i = 0; i < ids.length; i += MAX_HAS) batches.push(ids.slice(i, i + MAX_HAS));
  await Promise.all(batches.map(async (batch) => {
    const { payload } = await conn.request({ op: 'has' }, Buffer.from(batch.join(''), 'hex'));
    if (payload.length !== batch.length) throw connError('bad answer from the storage host');
    batch.forEach((id, k) => {
      if (payload[k] === 1) present.add(id);
    });
  }));
  return present;
}

async function readChunk(fh, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, position + off);
    if (!bytesRead) throw userError('The file got shorter while it was uploading. Upload it again.');
    off += bytesRead;
  }
  return buf;
}

async function writeAll(fh, buf, position) {
  let off = 0;
  while (off < buf.length) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off, position + off);
    off += bytesWritten;
  }
}

function fromJson(f) {
  if (!f || !FILE_ID.test(f.id) || typeof f.name !== 'string' || !Number.isSafeInteger(f.size) || f.size < 0) return null;
  const key = Buffer.from(String(f.key || ''), 'base64');
  const chunkSize = f.chunkSize;
  if (key.length !== 32 || !Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK - TAG) return null;
  if (!Array.isArray(f.chunks) || !f.chunks.every(isChunkId)) return null;
  const done = !!f.done && f.chunks.length === chunkCount(f.size, chunkSize);
  return {
    id: f.id,
    name: f.name,
    size: f.size,
    uploadedAt: typeof f.uploadedAt === 'string' ? f.uploadedAt : new Date(0).toISOString(),
    key,
    chunkSize,
    chunks: f.chunks.slice(),
    holders: Array.isArray(f.holders) ? f.holders.filter((h) => typeof h === 'string') : [],
    done,
    error: typeof f.error === 'string' && f.error ? f.error : (f.done && !done ? INTERRUPTED : null),
  };
}

function toJson(e) {
  return {
    id: e.id,
    name: e.name,
    size: e.size,
    uploadedAt: e.uploadedAt,
    key: e.key.toString('base64'),
    chunkSize: e.chunkSize,
    chunks: e.chunks,
    holders: e.holders,
    done: e.done,
    error: e.error || null,
  };
}

class StorageClient {
  // getRentals() -> active storage rentals [{ rental_id, epoch, spec: { gb }, host: { alias, pubkey, address, online } }]
  // openTunnel(rental, purpose) -> Promise<Duplex> (already past the host's {ok:true})
  constructor({ profile, userId, openTunnel, getRentals, log = () => {}, onChange = () => {} } = {}) {
    if (!profile || typeof profile.readSecret !== 'function' || typeof profile.writeSecret !== 'function') {
      throw new Error('StorageClient needs a profile');
    }
    const user = String(userId ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!user) throw new Error('StorageClient needs a user id');
    if (typeof openTunnel !== 'function' || typeof getRentals !== 'function') throw new Error('StorageClient needs openTunnel and getRentals');
    this.profile = profile;
    this.secretName = `storage-${user}`;
    this.openTunnel = openTunnel;
    this.getRentals = getRentals;
    this.log = log;
    this.onChange = onChange;
    this.files = new Map(); // fileId -> entry (manifest record + progress/job while busy)
    this.foreign = []; // manifest records this version can't read; kept as they are
    this.trash = {}; // rentalId -> chunk ids still to delete there
    this.queue = [];
    this.pumping = null;
    this.repairing = null;
    this.conns = new Map(); // rentalId -> Connection
    this.opening = new Map(); // rentalId -> Promise<Connection>
    this.lastRentals = [];
    this.rentalsLoaded = false; // false: nobody knows yet what is rented, so no file counts as gone
    this.closed = false;
    this.changeTimer = null;
    this.saveTimer = null;
    this.sweepTimer = null;
    this.load();
  }

  // ------------------------------------------------------------------ manifest (vault only)

  load() {
    const saved = this.profile.readSecret(this.secretName, null);
    let dirty = false;
    for (const raw of Array.isArray(saved?.files) ? saved.files : []) {
      const e = fromJson(raw);
      if (!e) {
        this.foreign.push(raw);
        continue;
      }
      if (!e.done && !e.error) {
        e.error = INTERRUPTED;
        dirty = true;
      }
      this.files.set(e.id, e);
    }
    const trash = saved?.trash && typeof saved.trash === 'object' ? saved.trash : {};
    for (const [rid, ids] of Object.entries(trash)) {
      const list = Array.isArray(ids) ? ids.filter(isChunkId) : [];
      if (list.length) this.trash[rid] = list;
    }
    if (dirty) this.save();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const data = { v: 1, files: [...[...this.files.values()].map(toJson), ...this.foreign], trash: this.trash };
    try {
      this.profile.writeSecret(this.secretName, data);
    } catch (e) {
      this.log(`could not save the file list: ${e.message}`);
    }
  }

  saveSoon() {
    if (this.saveTimer || this.closed) return;
    this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
    this.saveTimer.unref();
  }

  changed() {
    if (this.changeTimer || this.closed) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      try {
        this.onChange();
      } catch (e) {
        this.log(`onChange failed: ${e.message}`);
      }
    }, CHANGE_DELAY_MS);
    this.changeTimer.unref();
  }

  addTrash(rentalId, ids) {
    const set = new Set(this.trash[rentalId] || []);
    for (const id of ids) set.add(id);
    this.trash[rentalId] = [...set];
  }

  removeTrash(rentalId, ids) {
    const done = new Set(ids);
    const left = (this.trash[rentalId] || []).filter((id) => !done.has(id));
    if (left.length) this.trash[rentalId] = left;
    else delete this.trash[rentalId];
  }

  // ------------------------------------------------------------------ rentals and tunnels

  keepRentals(list) {
    this.rentalsLoaded = Array.isArray(list);
    this.lastRentals = cleanRentals(list);
    return this.lastRentals;
  }

  async rentalsNow() {
    let list;
    try {
      list = await this.getRentals();
    } catch (e) {
      this.rentalsLoaded = false;
      throw e;
    }
    return this.keepRentals(list);
  }

  rentalsSync() {
    let list;
    try {
      list = this.getRentals();
    } catch {
      this.rentalsLoaded = false;
      return this.lastRentals;
    }
    if (list && typeof list.then === 'function') {
      list.then((l) => this.keepRentals(l), () => {
        this.rentalsLoaded = false;
      });
      return this.lastRentals;
    }
    return this.keepRentals(list);
  }

  // One tunnel per rental, shared by every transfer and reopened when it breaks.
  async connection(rental) {
    if (this.closed) throw connError('storage is shutting down');
    const key = rental.rental_id;
    const conn = this.conns.get(key);
    if (conn && !conn.closed && conn.epoch === rental.epoch) return conn;
    if (conn) {
      this.conns.delete(key);
      conn.close();
    }
    let pending = this.opening.get(key);
    if (!pending) {
      pending = this.openConnection(rental).finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
    }
    return pending;
  }

  async openConnection(rental) {
    const purpose = { kind: 'storage', rental: rental.rental_id, epoch: rental.epoch };
    const tunnel = Promise.resolve().then(() => this.openTunnel(rental, purpose));
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(connError('the storage host did not answer')), OPEN_TIMEOUT_MS);
    });
    let stream;
    try {
      stream = await Promise.race([tunnel, timeout]);
    } catch (e) {
      tunnel.then((s) => s?.destroy?.(), () => {});
      if (e.code === 'CONN') throw e;
      const err = connError(e.message || 'could not connect');
      err.cause = e;
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (this.closed) {
      stream.destroy();
      throw connError('storage is shutting down');
    }
    const conn = new Connection(stream);
    conn.epoch = rental.epoch;
    conn.on('close', () => {
      if (this.conns.get(rental.rental_id) === conn) this.conns.delete(rental.rental_id);
    });
    this.conns.set(rental.rental_id, conn);
    this.startSweep();
    return conn;
  }

  // Closes tunnels nobody used for a while.
  startSweep() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const c of this.conns.values()) if (!c.busy && now - c.lastUsed > IDLE_CLOSE_MS) c.close();
      if (!this.conns.size) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }, 30000);
    this.sweepTimer.unref();
  }

  // ------------------------------------------------------------------ state

  // A finished file that surely can't come back: none of the spaces that hold it is rented any more, and every
  // space that still is rented was asked and is missing a part of it. Its key is only in this list, so when in
  // doubt (rentals not loaded, a host that didn't answer) the answer is no.
  isGone(e, active) {
    return this.rentalsLoaded && e.done && e.progress === undefined && !e.holders.some((h) => active.has(h)) &&
      [...active].every((rid) => e.lostOn?.has(rid));
  }

  state() {
    const rentals = this.rentalsSync();
    const active = new Set(rentals.map((r) => r.rental_id));
    let stored = 0;
    const files = [];
    for (const e of this.files.values()) {
      stored += storedBytes(e.size, e.chunkSize, e.chunks.length);
      const f = {
        id: e.id,
        name: e.name,
        size: e.size,
        uploadedAt: e.uploadedAt,
        copies: e.done ? e.holders.filter((h) => active.has(h)).length : 0,
      };
      if (e.progress !== undefined) f.progress = Math.max(0, Math.min(100, Math.floor(e.progress)));
      if (e.error) f.error = e.error;
      if (this.isGone(e, active)) f.gone = true;
      files.push(f);
    }
    files.reverse(); // newest first
    const quotaGb = rentals.length ? Math.min(...rentals.map((r) => Number(r.spec?.gb) || 0)) : 0;
    return { files, usedGb: Math.round(stored / 1e3) / 1e6, quotaGb };
  }

  // Space already promised to files on each host (failed uploads only count what they stored).
  reservedBytes() {
    let total = 0;
    for (const e of this.files.values()) total += storedBytes(e.size, e.chunkSize, e.error ? e.chunks.length : Infinity);
    return total;
  }

  // ------------------------------------------------------------------ upload

  // Queues the files and returns at once; progress shows up in state().
  async upload(paths) {
    if (this.closed) throw userError('Storage is shutting down.');
    const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && p);
    if (!list.length) throw userError('No files were chosen.');
    const rentals = await this.rentalsNow();
    if (!rentals.length) throw userError(NO_STORAGE);
    const items = [];
    for (const p of list) {
      const file = path.resolve(p);
      const name = path.basename(file);
      let st;
      try {
        st = await fsp.stat(file);
      } catch {
        throw userError(`Can't open "${name}".`);
      }
      if (!st.isFile()) throw userError(`"${name}" is a folder. Only files can be uploaded.`);
      items.push({ file, name, size: st.size });
    }
    const need = items.reduce((sum, it) => sum + storedBytes(it.size, CHUNK), 0);
    const free = Math.min(...rentals.map(quotaBytes)) - this.reservedBytes();
    if (need > free) throw spaceError(need, free, items.length > 1 ? 'these files need' : 'this file needs');
    for (const it of items) {
      const entry = {
        id: crypto.randomBytes(16).toString('hex'),
        name: it.name,
        size: it.size,
        uploadedAt: new Date().toISOString(),
        key: crypto.randomBytes(32),
        chunkSize: CHUNK,
        chunks: [],
        holders: [],
        done: false,
        error: null,
        progress: 0,
      };
      this.files.set(entry.id, entry);
      this.queue.push({ entry, file: it.file });
    }
    this.save();
    this.changed();
    this.pump();
    return { started: items.length };
  }

  pump() {
    if (this.pumping) return this.pumping;
    this.pumping = (async () => {
      while (this.queue.length && !this.closed) {
        const job = this.queue.shift();
        job.entry.job = this.uploadOne(job.entry, job.file);
        await job.entry.job;
        job.entry.job = null;
      }
    })()
      .catch((e) => this.log(`upload queue: ${e.message}`))
      .finally(() => {
        this.pumping = null;
        if (this.queue.length && !this.closed) this.pump();
      });
    return this.pumping;
  }

  // Resolves when every queued upload has finished (or failed).
  async whenIdle() {
    while (this.pumping) await this.pumping;
  }

  // Never rejects: problems end up in entry.error.
  async uploadOne(entry, file) {
    const n = chunkCount(entry.size, entry.chunkSize);
    const need = storedBytes(entry.size, entry.chunkSize);
    const targets = [];
    const inflight = [];
    let fh = null;
    try {
      const rentals = await this.rentalsNow();
      let pick = rentals.filter(isOnline);
      if (!pick.length) pick = rentals;
      if (!pick.length) throw userError(NO_STORAGE);
      const errors = [];
      let joining = true;
      let firstReady;
      const someReady = new Promise((resolve) => {
        firstReady = resolve;
      });
      const checks = Promise.all(pick.map(async (rental) => {
        try {
          const conn = await this.connection(rental);
          const { header } = await conn.request({ op: 'stat' });
          const free = Number(header.quota) - Number(header.used);
          if (!Number.isFinite(free)) throw connError('bad answer from the storage host');
          if (free < need) throw spaceError(need, free);
          if (!joining) return; // too slow for this file; repair() adds the copy later
          targets.push({ rental, ok: true, error: null, broken: new Set() });
          firstReady();
        } catch (e) {
          errors.push(e);
          this.log(`${hostName(rental)} can't take a file right now: ${detail(e)}`);
        }
      }));
      // once one host is ready, a slow one (e.g. offline but not yet marked so) doesn't hold the upload up for long
      let lateTimer;
      await Promise.race([checks, someReady.then(() => new Promise((resolve) => {
        lateTimer = setTimeout(resolve, LATE_HOST_MS);
        lateTimer.unref();
      }))]);
      clearTimeout(lateTimer);
      joining = false;
      if (!targets.length) throw bestError(errors);
      if (entry.cancelled) return;
      fh = await fsp.open(file, 'r');
      const before = await fh.stat();
      if (before.size !== entry.size) throw userError('The file changed before it could be uploaded. Upload it again.');
      let acked = 0;
      const putAll = async (id, blob) => {
        await Promise.all(targets.filter((t) => t.ok).map((t) => this.putTo(t, id, blob).catch((e) => {
          t.ok = false;
          t.error = e;
          this.log(`${hostName(t.rental)} failed while storing a file: ${detail(e)}`);
        })));
        acked++;
        entry.progress = (acked / n) * 100;
        this.saveSoon();
        this.changed();
      };
      for (let i = 0; i < n; i++) {
        if (entry.cancelled || this.closed || !targets.some((t) => t.ok)) break;
        const plain = await readChunk(fh, plainLength(entry.size, entry.chunkSize, i), i * entry.chunkSize);
        const blob = seal(entry.key, i, plain);
        const id = sha256hex(blob);
        entry.chunks.push(id);
        inflight.push(putAll(id, blob));
        if (inflight.length >= WINDOW) await inflight.shift();
      }
      await Promise.all(inflight.splice(0));
      if (entry.cancelled) return;
      if (this.closed) throw userError(INTERRUPTED);
      const ok = targets.filter((t) => t.ok);
      if (!ok.length) throw bestError(targets.map((t) => t.error));
      const after = await fh.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw userError('The file changed while it was uploading. Upload it again.');
      }
      entry.holders = ok.map((t) => t.rental.rental_id);
      entry.done = true;
      entry.error = null;
    } catch (e) {
      if (!entry.cancelled) {
        entry.error = this.closed ? INTERRUPTED : friendly(e);
        this.log(`upload failed: ${detail(e)}`);
      }
    } finally {
      await Promise.all(inflight);
      if (fh) await fh.close().catch(() => {});
      delete entry.progress;
      if (!entry.cancelled) this.save();
      this.changed();
    }
  }

  // A tunnel that breaks mid-upload is reopened (a couple of times per file); a host that
  // can't be reached at all is dropped for this file at once (repair() adds the copy later).
  putTo(t, id, blob) {
    return this.onTunnel(t.rental, t.broken, (conn) => conn.request({ op: 'put', chunk: id }, blob));
  }

  // Runs fn(conn) on the rental's tunnel. When an open tunnel breaks, fn is retried on a new one,
  // up to 3 broken tunnels per `broken` set (several requests fail together when one tunnel
  // drops, so tunnels are counted, not failures). An unreachable host fails at once.
  async onTunnel(rental, broken, fn) {
    for (;;) {
      const conn = await this.connection(rental);
      try {
        return await fn(conn);
      } catch (e) {
        if (e.code !== 'CONN' || this.closed) throw e;
        broken.add(conn);
        if (broken.size > 2) throw e;
      }
    }
  }

  // ------------------------------------------------------------------ download

  // Hosts that hold the whole file first, online ones before offline ones.
  sourcesFor(entry, rentals) {
    const rank = (r) => (entry.holders.includes(r.rental_id) ? 0 : 2) + (isOnline(r) ? 0 : 1);
    return [...rentals].sort((a, b) => rank(a) - rank(b));
  }

  async download(fileId, destPath) {
    const entry = this.files.get(String(fileId));
    if (!entry) throw userError('That file is not in your storage.');
    if (!entry.done) throw userError(entry.error ? 'This file never finished uploading, so it cannot be downloaded.' : 'This file is still uploading.');
    if (typeof destPath !== 'string' || !destPath) throw userError('Choose where to save the file.');
    const dest = path.resolve(destPath);
    const order = this.sourcesFor(entry, await this.rentalsNow());
    if (!order.length) throw userError('Your storage is not available right now.');
    const health = new Map();
    const n = entry.chunks.length;
    const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${crypto.randomBytes(4).toString('hex')}.fcpart`);
    entry.progress = 0;
    this.changed();
    let fh = null;
    try {
      try {
        fh = await fsp.open(tmp, 'wx');
      } catch (e) {
        throw userError(`Can't save the file there: ${e.message}`);
      }
      const fetches = [];
      let next = 0;
      const startNext = () => {
        if (next >= n) return;
        const p = this.fetchChunk(entry, next++, order, health);
        p.catch(() => {}); // awaited below, in order
        fetches.push(p);
      };
      for (let k = 0; k < WINDOW; k++) startNext();
      for (let i = 0; i < n; i++) {
        const plain = await fetches.shift();
        startNext();
        await writeAll(fh, plain, i * entry.chunkSize);
        entry.progress = ((i + 1) / n) * 100;
        this.changed();
      }
      await fh.sync();
      await fh.close();
      fh = null;
      await retry(() => fsp.rename(tmp, dest));
      return { path: dest, size: entry.size };
    } catch (e) {
      if (fh) await fh.close().catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e.userMessage ? e : userError(`Could not save the file: ${e.message}`);
    } finally {
      delete entry.progress;
      this.changed();
    }
  }

  // One chunk, checked twice (SHA-256 name + GCM tag); a bad or missing copy falls back to the next host.
  // health: rentalId -> { dead, broken } shared by every chunk of one download.
  async fetchChunk(entry, i, order, health) {
    const id = entry.chunks[i];
    for (const rental of order) {
      let h = health.get(rental.rental_id);
      if (!h) health.set(rental.rental_id, (h = { dead: false, broken: new Set() }));
      if (h.dead) continue;
      try {
        return await this.onTunnel(rental, h.broken, async (conn) => {
          const { payload } = await conn.request({ op: 'get', chunk: id });
          if (sha256hex(payload) !== id) throw new Error('damaged chunk (hash mismatch)');
          const plain = unseal(entry.key, i, payload);
          if (plain.length !== plainLength(entry.size, entry.chunkSize, i)) throw new Error('damaged chunk (wrong size)');
          return plain;
        });
      } catch (e) {
        if (e.code === 'CONN') h.dead = true;
        this.log(`part ${i + 1} not available from ${hostName(rental)}: ${detail(e)}`);
      }
    }
    throw userError(`Could not download "${entry.name}": none of your storage hosts can send all of it right now. Try again later.`);
  }

  // A chunk's raw bytes from any of `rentals`, checked against its id.
  async fetchBlob(id, rentals) {
    let last = null;
    for (const rental of rentals) {
      try {
        const conn = await this.connection(rental);
        const { payload } = await conn.request({ op: 'get', chunk: id });
        if (sha256hex(payload) !== id) throw new Error('damaged chunk (hash mismatch)');
        return payload;
      } catch (e) {
        last = e;
      }
    }
    throw last || new Error('no copy of this chunk is reachable');
  }

  // ------------------------------------------------------------------ delete

  async delete(fileId) {
    const { deleted } = await this.deleteMany([fileId]);
    return { deleted: deleted > 0 };
  }

  // Deletes any number of files at once; uploads among them are cancelled.
  async deleteMany(fileIds) {
    const ids = new Set((Array.isArray(fileIds) ? fileIds : []).map(String));
    const entries = [...this.files.values()].filter((e) => ids.has(e.id));
    await this.drop(entries);
    return { deleted: entries.length };
  }

  // Clears failed uploads and files that are not stored any more. Files that are stored, waiting or uploading stay.
  async clearFailed() {
    let rentals = [];
    try {
      rentals = await this.rentalsNow();
    } catch (e) {
      this.log(`could not list storage rentals: ${e.message}`);
    }
    const active = new Set(rentals.map((r) => r.rental_id));
    const entries = [...this.files.values()].filter((e) => (e.error && !e.done) || this.isGone(e, active));
    await this.drop(entries);
    return { cleared: entries.length };
  }

  // The files are gone from the list at once; their chunks are deleted from the hosts in the background (one wait
  // for all of them, so a quick delete is complete when this returns).
  async drop(entries) {
    if (!entries.length) return;
    const chunks = () => [...new Set(entries.flatMap((e) => e.chunks))];
    for (const e of entries) {
      e.cancelled = true;
      this.files.delete(e.id);
    }
    this.queue = this.queue.filter((j) => !j.entry.cancelled);
    if (chunks().length) this.addTrash(ANY_HOST, chunks()); // kept until the hosts were asked, in case the app closes
    this.save();
    this.changed();
    const clean = async () => {
      await Promise.all(entries.map((e) => e.job)); // a cancelled upload can still add its last chunks
      if (chunks().length) await this.removeChunks(chunks());
    };
    let timer;
    await Promise.race([
      clean(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, DELETE_WAIT_MS);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  // Best effort, never rejects; whatever can't be deleted now is retried by repair().
  async removeChunks(ids) {
    let rentals = [];
    try {
      rentals = await this.rentalsNow();
    } catch (e) {
      this.log(`could not list storage rentals: ${e.message}`);
    }
    if (!this.rentalsLoaded || this.closed) {
      this.addTrash(ANY_HOST, ids);
      this.save();
      return;
    }
    await Promise.all(rentals.map(async (rental) => {
      if (!isOnline(rental)) {
        this.addTrash(rental.rental_id, ids);
        return;
      }
      try {
        const conn = await this.connection(rental);
        await runLimited(ids, DEL_WINDOW, (id) => conn.request({ op: 'del', chunk: id }));
      } catch (e) {
        this.addTrash(rental.rental_id, ids);
        this.log(`${hostName(rental)} could not delete now, will retry: ${detail(e)}`);
      }
    }));
    this.removeTrash(ANY_HOST, ids);
    this.save();
  }

  // ------------------------------------------------------------------ repair

  // Brings every file back to one copy per active storage rental: checks which chunks each
  // reachable host holds, copies missing ones from another host, and finishes pending deletes.
  repair() {
    if (!this.repairing) {
      this.repairing = this.doRepair()
        .catch((e) => {
          this.log(`repair failed: ${detail(e)}`);
          return { copied: 0 };
        })
        .finally(() => {
          this.repairing = null;
        });
    }
    return this.repairing;
  }

  async doRepair() {
    if (this.closed) return { copied: 0 };
    const rentals = await this.rentalsNow();
    if (!rentals.length) return { copied: 0 };
    const active = new Set(rentals.map((r) => r.rental_id));
    if (this.trash[ANY_HOST]) for (const rid of active) this.addTrash(rid, this.trash[ANY_HOST]);
    for (const rid of Object.keys(this.trash)) if (!active.has(rid)) delete this.trash[rid];

    const files = [...this.files.values()].filter((f) => f.done);
    const allIds = [...new Set(files.flatMap((f) => f.chunks))];
    const have = new Map(); // rentalId -> { rental, set of chunk ids it holds }
    await Promise.all(rentals.filter(isOnline).map(async (rental) => {
      try {
        const conn = await this.connection(rental);
        const junk = this.trash[rental.rental_id];
        if (junk) {
          await runLimited(junk, DEL_WINDOW, (id) => conn.request({ op: 'del', chunk: id }));
          this.removeTrash(rental.rental_id, junk);
        }
        have.set(rental.rental_id, { rental, set: await hasChunks(conn, allIds) });
      } catch (e) {
        this.log(`${hostName(rental)} can't be checked right now: ${detail(e)}`);
      }
    }));

    const found = new Set([...have.values()].flatMap(({ set }) => [...set]));
    for (const f of files) f.lostOn = f.chunks.every((id) => found.has(id)) ? null : new Set(have.keys());

    let copied = 0;
    for (const f of files) {
      if (this.closed) break;
      if (!this.files.has(f.id)) continue;
      const holders = new Set(f.holders.filter((h) => active.has(h)));
      for (const [rid, { set }] of have) {
        if (f.chunks.every((id) => set.has(id))) holders.add(rid);
        else holders.delete(rid);
      }
      for (const [rid, { rental, set }] of have) {
        if (holders.has(rid) || !this.files.has(f.id)) continue;
        try {
          await this.copyMissing(f, rental, set, have);
          if (this.files.has(f.id) && f.chunks.every((id) => set.has(id))) {
            holders.add(rid);
            copied++;
          }
        } catch (e) {
          this.log(`could not add a copy on ${hostName(rental)}: ${detail(e)}`);
        }
      }
      if (this.files.has(f.id)) f.holders = [...holders];
    }
    this.save();
    this.changed();
    return { copied };
  }

  async copyMissing(f, target, targetSet, have) {
    const missing = [...new Set(f.chunks.filter((id) => !targetSet.has(id)))];
    await runLimited(missing, WINDOW, async (id) => {
      if (!this.files.has(f.id) || this.closed) return;
      const sources = [...have.values()].filter((h) => h.rental.rental_id !== target.rental_id && h.set.has(id)).map((h) => h.rental);
      const blob = await this.fetchBlob(id, sources);
      if (!this.files.has(f.id) || this.closed) return;
      const conn = await this.connection(target);
      await conn.request({ op: 'put', chunk: id }, blob);
      targetSet.add(id);
    });
  }

  // ------------------------------------------------------------------ shutdown

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.changeTimer);
    clearTimeout(this.saveTimer);
    clearInterval(this.sweepTimer);
    this.changeTimer = null;
    this.saveTimer = null;
    this.sweepTimer = null;
    for (const job of this.queue) job.entry.error = INTERRUPTED;
    this.queue = [];
    for (const c of this.conns.values()) c.close();
    this.conns.clear();
    this.save();
  }
}

module.exports = { StorageClient, CHUNK };
