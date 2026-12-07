'use strict';
// One work package = ONE .tar.gz file. Pure Node: a small streaming tar (ustar) writer with gzip, and a strict,
// streaming reader that only ever writes regular files and folders inside the folder it is given.
//
//   const p = await createPackage({ out, files: [{ local, rel }], dirs, before: [{ name, data }], after: (list) => [...] })
//     -> { bytes, sha256, rawBytes, files: [{ path, size, sha256, mtime }] }       (sha256 = of the .tar.gz file)
//   const r = await openPackage(file, destDir, { strip: 'files/', keep: { 'result.json': 1 << 20 }, maxBytes, maxEntries })
//     -> { files: [{ path, size, sha256 }], dirs: [...], meta: { 'result.json': Buffer }, bytes }
//
// The reader refuses (and writes nothing): absolute paths, drive letters, "..", backslashes, names Windows can't hold,
// links of any kind, devices, too many entries or too many bytes (zip-bomb guard), and damaged archives. Files are
// first written into a hidden staging folder inside destDir and only moved into place when the whole package is good.
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const BLOCK = 512;
const ZERO = Buffer.alloc(BLOCK);
const MAX_OCTAL = 0o77777777777; // 11 octal digits
const MAX_META = 1 << 20; // pax / long-name records
const DEFAULT_MAX_ENTRIES = 20000;
const MAX_PATH_CHARS = 1000;
const MAX_DEPTH = 64;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;
const BAD_CHARS = /[<>:"|?*\\\x00-\x1f]/;
const COMPRESSED_EXT = /\.(mp4|mov|mkv|avi|webm|wmv|flv|m4v|mpg|mpeg|3gp|ts|mp3|aac|m4a|ogg|opus|flac|jpg|jpeg|png|gif|webp|heic|avif|zip|gz|tgz|bz2|xz|zst|7z|rar|pdf|docx|xlsx|pptx|jar|apk)$/i;

function packageError(message, code = 'bad-package') {
  const e = new Error(message);
  e.code = code;
  e.user = true;
  return e;
}

// ---------------------------------------------------------------- names

// Checks one path inside a package ("a/b/c.txt", '/'-separated) and returns its clean segments, or throws.
function cleanSegments(name) {
  if (typeof name !== 'string' || !name) throw packageError('The package has a file without a name.');
  if (name.includes('\0')) throw packageError('The package has a broken file name.');
  if (name.includes('\\')) throw packageError(`The package has a file name with a backslash: ${name.slice(0, 80)}`);
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw packageError(`The package tried to write outside its folder: ${name.slice(0, 80)}`);
  const parts = name.split('/').filter((s) => s !== '' && s !== '.');
  if (!parts.length) throw packageError('The package has a file without a name.');
  if (parts.length > MAX_DEPTH || name.length > MAX_PATH_CHARS) throw packageError('The package has a file name that is too long.');
  for (const s of parts) {
    if (s === '..') throw packageError(`The package tried to write outside its folder: ${name.slice(0, 80)}`);
    if (BAD_CHARS.test(s) || /[. ]$/.test(s) || /^\.+$/.test(s) || RESERVED.test(s) || s.length > 255) {
      throw packageError(`The package has a file name Windows can't use: ${s.slice(0, 80)}`);
    }
  }
  return parts;
}

// ---------------------------------------------------------------- writer

function octal(buf, offset, length, value) {
  buf.write(`${Math.floor(value).toString(8).padStart(length - 1, '0')}\0`, offset, length, 'latin1');
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body);
  let len = bodyLen + 1;
  while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen;
  return Buffer.from(`${len}${body}`, 'utf8');
}

function rawHeader({ nameBytes, prefixBytes, size, type, mtime, mode }) {
  const h = Buffer.alloc(BLOCK);
  nameBytes.copy(h, 0, 0, Math.min(100, nameBytes.length));
  octal(h, 100, 8, mode);
  octal(h, 108, 8, 0);
  octal(h, 116, 8, 0);
  octal(h, 124, 12, Math.min(size, MAX_OCTAL));
  octal(h, 136, 12, Math.max(0, Math.min(mtime, MAX_OCTAL)));
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'latin1');
  h.write('ustar\0', 257, 6, 'latin1');
  h.write('00', 263, 2, 'latin1');
  if (prefixBytes) prefixBytes.copy(h, 345, 0, Math.min(155, prefixBytes.length));
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return h;
}

// Header block(s) for one entry: plain ustar when the name fits (directly or split into prefix + name),
// otherwise a pax 'x' header carrying the full UTF-8 name first.
function headerBlocks(name, size, type, mtime) {
  const mode = type === '5' ? 0o755 : 0o644;
  const bytes = Buffer.from(name, 'utf8');
  if (bytes.length <= 100 && size <= MAX_OCTAL) return [rawHeader({ nameBytes: bytes, size, type, mtime, mode })];
  if (size <= MAX_OCTAL && bytes.length <= 256) {
    for (let i = bytes.length - 1; i > 0; i -= 1) {
      if (bytes[i] !== 0x2f) continue;
      const prefix = bytes.subarray(0, i);
      const rest = bytes.subarray(i + 1);
      if (prefix.length <= 155 && rest.length <= 100 && rest.length > 0) {
        return [rawHeader({ nameBytes: rest, prefixBytes: prefix, size, type, mtime, mode })];
      }
      if (prefix.length <= 155) break;
    }
  }
  const records = [];
  if (bytes.length > 100) records.push(paxRecord('path', name));
  if (size > MAX_OCTAL) records.push(paxRecord('size', String(size)));
  const body = Buffer.concat(records);
  const paxName = Buffer.from(`PaxHeader/${String(name).replace(/[^\x20-\x7e]/g, '_').slice(-80)}`, 'latin1');
  const out = [rawHeader({ nameBytes: paxName, size: body.length, type: 'x', mtime, mode: 0o644 }), body];
  if (body.length % BLOCK) out.push(Buffer.alloc(BLOCK - (body.length % BLOCK)));
  let short = bytes.subarray(0, 100);
  while (short.length && (short[short.length - 1] & 0xc0) === 0x80) short = short.subarray(0, short.length - 1);
  if (short.length && short[short.length - 1] >= 0xc0) short = short.subarray(0, short.length - 1);
  out.push(rawHeader({ nameBytes: short, size, type, mtime, mode }));
  return out;
}

function* memoryEntry(name, data, mtime) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  yield* headerBlocks(name, buf.length, '0', mtime);
  if (buf.length) yield buf;
  if (buf.length % BLOCK) yield Buffer.alloc(BLOCK - (buf.length % BLOCK));
}

// Fast gzip for packages that are mostly already-compressed media, normal gzip otherwise.
function gzipLevel(files, sizes) {
  let compressible = 0;
  let total = 0;
  files.forEach((f, i) => {
    total += sizes[i];
    if (!COMPRESSED_EXT.test(f.rel)) compressible += sizes[i];
  });
  if (total > 256 * 1024 * 1024 && compressible < total / 2) return 1;
  return compressible >= total / 2 ? 6 : 1;
}

// files: [{ local, rel }] (rel uses '/'), dirs: ['a', 'a/b'] extra (e.g. empty) folders,
// before: [{ name, data }] written first, after(list) -> [{ name, data }] written last (e.g. a manifest with the hashes).
async function createPackage({ out, files = [], dirs = [], before = [], after = null, level, onProgress = () => {} }) {
  const list = files.map((f) => ({ local: f.local, rel: cleanSegments(f.rel).join('/') }));
  const stats = await Promise.all(list.map((f) => fsp.stat(f.local)));
  stats.forEach((st, i) => {
    if (!st.isFile()) throw packageError(`"${list[i].rel}" is not a file.`, 'not-file');
  });
  const sizes = stats.map((st) => st.size);
  const rawTotal = sizes.reduce((a, b) => a + b, 0);
  const now = Math.floor(Date.now() / 1000);
  const results = [];
  let rawDone = 0;
  const folders = new Set();
  for (const d of dirs) folders.add(cleanSegments(d).join('/'));
  for (const f of list) {
    const parts = f.rel.split('/');
    for (let i = 1; i < parts.length; i += 1) folders.add(parts.slice(0, i).join('/'));
  }
  async function* blocks() {
    for (const e of before) yield* memoryEntry(e.name, e.data, now);
    for (const d of [...folders].sort()) yield* headerBlocks(`${d}/`, 0, '5', now);
    for (let i = 0; i < list.length; i += 1) {
      const f = list[i];
      const size = sizes[i];
      const mtime = Math.floor(stats[i].mtimeMs / 1000);
      yield* headerBlocks(f.rel, size, '0', mtime);
      const hash = crypto.createHash('sha256');
      let got = 0;
      if (size) {
        for await (const chunk of fs.createReadStream(f.local, { highWaterMark: 1 << 20, end: size - 1 })) {
          got += chunk.length;
          hash.update(chunk);
          rawDone += chunk.length;
          onProgress(rawDone, rawTotal);
          yield chunk;
        }
      }
      if (got !== size) throw packageError(`"${path.basename(f.local)}" changed while it was being packed. Try again.`, 'changed');
      if (size % BLOCK) yield Buffer.alloc(BLOCK - (size % BLOCK));
      results.push({ path: f.rel, size, sha256: hash.digest('hex'), mtime });
    }
    if (after) for (const e of after(results)) yield* memoryEntry(e.name, e.data, now);
    yield ZERO;
    yield ZERO;
  }
  const outHash = crypto.createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      outHash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await pipeline(Readable.from(blocks(), { objectMode: false }), zlib.createGzip({ level: level ?? gzipLevel(list, sizes) }), counter, fs.createWriteStream(out));
  onProgress(rawTotal, rawTotal);
  return { bytes, sha256: outHash.digest('hex'), rawBytes: rawTotal, files: results };
}

// ---------------------------------------------------------------- reader

function readOctal(buf, start, length) {
  if (buf[start] & 0x80) {
    // GNU base-256 (only positive sizes make sense here)
    if (buf[start] & 0x40) throw packageError('The package is damaged (negative number).', 'damaged');
    let v = buf[start] & 0x3f;
    for (let i = start + 1; i < start + length; i += 1) v = v * 256 + buf[i];
    if (!Number.isSafeInteger(v)) throw packageError('The package is damaged (number too big).', 'damaged');
    return v;
  }
  const text = buf.toString('latin1', start, start + length).replace(/[\0 ]+$/, '').replace(/^[\0 ]+/, '');
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw packageError('The package is damaged (bad number).', 'damaged');
  return parseInt(text, 8);
}

function checksumOk(h) {
  const want = readOctal(h, 148, 8);
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : h[i];
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  return want === unsigned || want === signed;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
function decodeName(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw packageError('The package has a file name that is not valid text.');
  }
}

function cstring(buf, start, length) {
  const end = buf.indexOf(0, start);
  return buf.subarray(start, end < 0 || end > start + length ? start + length : end);
}

// Only the pax keys this reader uses; everything else is ignored, so a package can't grow memory with unique keys.
const PAX_KEYS = new Set(['path', 'size']);
function parsePax(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    if (buf[i] === 0) break;
    const sp = buf.indexOf(0x20, i);
    if (sp < 0) throw packageError('The package is damaged (pax).', 'damaged');
    const len = Number(buf.toString('latin1', i, sp));
    if (!Number.isSafeInteger(len) || len <= sp - i || i + len > buf.length) throw packageError('The package is damaged (pax).', 'damaged');
    const rec = buf.subarray(sp + 1, i + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq > 0) {
      const key = rec.toString('latin1', 0, eq);
      if (PAX_KEYS.has(key)) out[key] = Buffer.from(rec.subarray(eq + 1));
    }
    i += len;
  }
  return out;
}

// Metadata headers (pax 'x'/'g', GNU 'L') allowed before one real entry, and in the whole package.
const MAX_META_RUN = 16;
const metaBudget = (maxEntries) => maxEntries * 2 + 16;

// Pulls exactly n bytes at a time out of a stream of chunks.
class ByteQueue {
  constructor(iterator) {
    this.it = iterator;
    this.chunks = [];
    this.length = 0;
    this.done = false;
  }

  async fill(n) {
    while (this.length < n && !this.done) {
      const { value, done } = await this.it.next();
      if (done) this.done = true;
      else if (value.length) {
        this.chunks.push(value);
        this.length += value.length;
      }
    }
    return this.length >= n;
  }

  take(n) {
    const out = [];
    let need = n;
    while (need > 0) {
      const c = this.chunks[0];
      if (c.length <= need) {
        out.push(c);
        this.chunks.shift();
        need -= c.length;
      } else {
        out.push(c.subarray(0, need));
        this.chunks[0] = c.subarray(need);
        need = 0;
      }
    }
    this.length -= n;
    return out.length === 1 ? out[0] : Buffer.concat(out, n);
  }

  // Up to n bytes of what is available (at least 1 if possible).
  async some(n) {
    if (!this.length && !(await this.fill(1))) return null;
    const c = this.chunks[0];
    const k = Math.min(n, c.length);
    return this.take(k);
  }
}

const sameDir = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (root, p) => sameDir(p, root) || (process.platform === 'win32' ? p.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`) : p.startsWith(`${root}${path.sep}`));

// Opens a package into destDir. strip: only entries under this folder are written (without it); everything else
// must be listed in keep (read into memory, up to the given size) or the package is refused.
// verify({ meta, files }) may throw to refuse the package before anything is moved into destDir.
async function openPackage(file, destDir, opts = {}) {
  const {
    strip = '', keep = {}, maxBytes = 20 * 1024 ** 3, maxEntries = DEFAULT_MAX_ENTRIES, overwrite = false,
    verify = null, onProgress = () => {},
  } = opts;
  const stripParts = strip ? cleanSegments(strip) : [];
  const dest = path.resolve(destDir);
  await fsp.mkdir(dest, { recursive: true });
  const realDest = await fsp.realpath(dest);
  const staging = path.join(dest, `.fastcompute-unpack-${crypto.randomBytes(6).toString('hex')}`);
  await fsp.mkdir(staging);
  const files = [];
  const byLower = new Map(); // lowercased path -> path (Windows can't hold two names that differ only in case)
  const dirs = new Set();
  const meta = {};
  let total = 0;
  let entries = 0;
  let metaRun = 0;
  let metaTotal = 0;
  const source = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  const gunzip = zlib.createGunzip();
  let packed = 0;
  let packedTotal = 0;
  try {
    packedTotal = (await fsp.stat(file)).size;
  } catch {
    // reported by the stream
  }
  source.on('data', (c) => {
    packed += c.length;
    onProgress(packed, packedTotal);
  });
  source.on('error', (e) => gunzip.destroy(e));
  source.pipe(gunzip);
  const q = new ByteQueue(gunzip[Symbol.asyncIterator]());
  let ended = false;
  try {
    let longName = null;
    let pax = {};
    for (;;) {
      if (!(await q.fill(BLOCK))) throw packageError('The package is damaged (it ends too early).', 'damaged');
      const h = q.take(BLOCK);
      if (h.equals(ZERO)) {
        ended = true;
        break;
      }
      if (!checksumOk(h)) throw packageError('The package is damaged (bad header).', 'damaged');
      const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
      let size = readOctal(h, 124, 12);
      if (pax.size !== undefined && type !== 'x' && type !== 'g' && type !== 'L') {
        size = Number(pax.size.toString('latin1'));
        if (!Number.isSafeInteger(size) || size < 0) throw packageError('The package is damaged (size).', 'damaged');
      }
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      if (type === 'x' || type === 'g' || type === 'L') {
        metaRun += 1;
        metaTotal += 1;
        if (metaRun > MAX_META_RUN || metaTotal > metaBudget(maxEntries)) {
          throw packageError('The package is damaged (too many extra headers).', 'damaged');
        }
        if (size > MAX_META) throw packageError('The package has a header that is too big.');
        total += size; // metadata counts toward the unpack limit too, so it can't make endless work
        if (total > maxBytes) throw packageError('The result is much bigger than its package, so it was not opened (safety limit).', 'too-big');
        if (!(await q.fill(padded))) throw packageError('The package is damaged (it ends too early).', 'damaged');
        const body = q.take(padded).subarray(0, size);
        if (type === 'x') pax = { ...pax, ...parsePax(body) };
        else if (type === 'L') longName = Buffer.from(cstring(body, 0, body.length));
        continue;
      }
      metaRun = 0;
      if (type === '1' || type === '2' || type === 'K') throw packageError('The package has a link in it. Links are not allowed.', 'link');
      if (type !== '0' && type !== '7' && type !== '5') throw packageError('The package has something that is not a file or a folder.', 'special');
      entries += 1;
      if (entries > maxEntries) throw packageError(`The package has too many files (more than ${maxEntries}).`, 'too-many');
      let nameBytes;
      if (pax.path) nameBytes = pax.path;
      else if (longName) nameBytes = longName;
      else {
        const name = cstring(h, 0, 100);
        const magic = h.toString('latin1', 257, 262);
        const prefix = magic === 'ustar' ? cstring(h, 345, 155) : Buffer.alloc(0);
        nameBytes = prefix.length ? Buffer.concat([prefix, Buffer.from('/'), name]) : name;
      }
      pax = {};
      longName = null;
      const parts = cleanSegments(decodeName(nameBytes));
      const isDir = type === '5';
      const under = stripParts.length && parts.length > stripParts.length
        && stripParts.every((s, i) => s === parts[i]) ? parts.slice(stripParts.length) : null;
      const rel = stripParts.length ? under : parts;
      const whole = parts.join('/');
      if (!rel) {
        if (isDir && stripParts.length && parts.length <= stripParts.length && stripParts.slice(0, parts.length).every((s, i) => s === parts[i])) continue;
        if (isDir || !Object.prototype.hasOwnProperty.call(keep, whole)) throw packageError(`The package has an unexpected entry: ${whole.slice(0, 80)}`, 'unexpected');
        if (size > keep[whole]) throw packageError(`${whole} in the package is too big.`);
        total += size;
        if (total > maxBytes) throw packageError('The result is much bigger than its package, so it was not opened (safety limit).', 'too-big');
        if (!(await q.fill(padded))) throw packageError('The package is damaged (it ends too early).', 'damaged');
        meta[whole] = Buffer.from(q.take(padded).subarray(0, size));
        continue;
      }
      if (isDir) {
        if (size) throw packageError('The package is damaged (folder with data).', 'damaged');
        await fsp.mkdir(path.join(staging, ...rel), { recursive: true });
        dirs.add(rel.join('/'));
        continue;
      }
      total += size;
      if (total > maxBytes) throw packageError('The result is much bigger than its package, so it was not opened (safety limit).', 'too-big');
      const target = path.join(staging, ...rel);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const fh = await fsp.open(target, 'w');
      const hash = crypto.createHash('sha256');
      try {
        let left = size;
        while (left > 0) {
          const chunk = await q.some(Math.min(left, 1 << 20));
          if (!chunk) throw packageError('The package is damaged (it ends too early).', 'damaged');
          hash.update(chunk);
          await fh.write(chunk);
          left -= chunk.length;
        }
      } finally {
        await fh.close();
      }
      const pad = padded - size;
      if (pad) {
        if (!(await q.fill(pad))) throw packageError('The package is damaged (it ends too early).', 'damaged');
        q.take(pad);
      }
      const key = rel.join('/');
      const lower = key.toLowerCase();
      const same = byLower.get(lower);
      if (same === key) files.splice(files.findIndex((f) => f.path === key), 1); // the later copy wins, like tar
      else if (same !== undefined) {
        throw packageError(`The package has two files whose names only differ in capital letters (${key.slice(0, 80)}). Windows can't keep both.`, 'case');
      }
      byLower.set(lower, key);
      files.push({ path: key, size, sha256: hash.digest('hex') });
    }
    if (verify) await verify({ meta, files: files.slice() });

    // commit: move everything from staging into place
    const madeDirs = new Map();
    const ensureDir = async (relParts) => {
      const dir = path.join(dest, ...relParts);
      const key = dir.toLowerCase();
      if (madeDirs.has(key)) return dir;
      await fsp.mkdir(dir, { recursive: true });
      const real = await fsp.realpath(dir);
      if (!inside(realDest, real)) throw packageError('The result folder points somewhere else (a link), so the package was not opened.', 'escape');
      madeDirs.set(key, true);
      return dir;
    };
    for (const d of [...dirs].sort()) await ensureDir(d.split('/'));
    for (const f of files) {
      const parts = f.path.split('/');
      const dir = await ensureDir(parts.slice(0, -1));
      const to = path.join(dir, parts[parts.length - 1]);
      if (!overwrite) {
        let exists = false;
        try {
          await fsp.lstat(to);
          exists = true;
        } catch {
          // free
        }
        if (exists) throw packageError(`${f.path} is already in the result folder.`, 'exists');
      } else {
        const st = await fsp.lstat(to).catch(() => null);
        if (st && !st.isFile()) throw packageError(`${f.path} is a folder or link on your PC, so it was not replaced.`, 'exists');
      }
      await fsp.rename(path.join(staging, ...parts), to);
    }
    return { files, dirs: [...dirs], meta, bytes: total };
  } catch (e) {
    // zlib reports a damaged or cut-off .gz with its own codes
    if (!e.user && (String(e.code || '').startsWith('Z_') || /unexpected end of file|incorrect header check|invalid/i.test(e.message))) {
      throw packageError('The package is damaged (it could not be unzipped).', 'damaged');
    }
    throw e;
  } finally {
    source.destroy();
    gunzip.destroy();
    await fsp.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    void ended;
  }
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest('hex');
}

// Safety limit for opening a package: 20 x its size, at least 1 GB (outputs like logs compress very well) and
// never more than 20 GB.
function unpackLimit(packageBytes) {
  return Math.min(20 * 1024 ** 3, Math.max(1024 ** 3, 20 * Number(packageBytes || 0)));
}

module.exports = {
  createPackage, openPackage, sha256File, unpackLimit, cleanSegments, packageError, headerBlocks, gzipLevel, BLOCK,
};
