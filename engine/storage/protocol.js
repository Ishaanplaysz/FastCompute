'use strict';
// FastCompute storage wire protocol. It runs inside a tunnel that is already encrypted and
// authenticated (net/secure-channel.js), between a renter's StorageClient and a host's HostStore.
//
// Every message is one frame:
//   u32 BE header length | u32 BE payload length | header (UTF-8 JSON object) | payload (raw bytes)
// Header <= 8 KiB, payload <= 8 MiB. Anything else is a protocol error and closes the tunnel.
//
// Requests carry a numeric id and may be pipelined; the host answers them in order, echoing the id:
//   { id, ok: true, ... }  or  { id, ok: false, code, error }
//   put  { op: 'put', chunk }  payload = chunk bytes; chunk must be SHA-256(payload) as 64 lowercase hex
//                              -> { stored: boolean }  (false = it was already there)
//   get  { op: 'get', chunk }  -> payload = chunk bytes
//   has  { op: 'has' }         payload = N raw 32-byte chunk ids (N <= 8192) -> payload = N bytes, 1 = stored
//   del  { op: 'del', chunk }  -> { deleted: boolean }
//   stat { op: 'stat' }        -> { v, used, quota }  (bytes, as counted against the quota)
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const VERSION = 1;
const MAX_HEADER = 8 * 1024;
const MAX_CHUNK = 8 * 1024 * 1024;
const MAX_HAS = 8192;
// Every stored chunk costs at least one disk cluster, so millions of tiny chunks can't flood a host's disk.
const MIN_BLOB_COST = 4096;
const SLICE = 256 * 1024;
const EMPTY = Buffer.alloc(0);
const CHUNK_ID = /^[0-9a-f]{64}$/;
const QUIET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE']);

const isChunkId = (s) => typeof s === 'string' && CHUNK_ID.test(s);
const sha256hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const blobCost = (len) => Math.max(MIN_BLOB_COST, len);

// Network / protocol failure: the caller may try another host or reconnect.
function connError(message) {
  const e = new Error(message);
  e.code = 'CONN';
  return e;
}

// An error the host reports to the renter (code + short text, never host paths or internals).
function hostError(code, message) {
  const e = new Error(message);
  e.code = code;
  e.expose = true;
  return e;
}

// What the renter's UI shows. The host's own text is only kept as `detail` for logs, so a
// malicious host can't put arbitrary text in front of the renter.
const REMOTE_TEXT = {
  QUOTA: 'Not enough space left in your storage.',
  NO_SPACE: "The storage host's disk is full.",
  NOT_FOUND: 'The storage host does not have this part.',
  BAD_ID: 'Invalid chunk id.',
  BAD_HASH: 'A part of the file was damaged on the way.',
  BAD_REQUEST: 'The storage host rejected the request.',
  BAD_OP: 'The storage host runs an older FastCompute.',
  GONE: 'This storage rental has ended.',
  NO_FILES: 'This storage gives a rented PC more space, so it keeps no files.',
  IO: 'The storage host could not use its disk.',
};

function remoteError(header) {
  const code = typeof header.code === 'string' && /^[A-Z_]{1,20}$/.test(header.code) ? header.code : 'ERROR';
  const e = new Error(REMOTE_TEXT[code] || `The storage host refused (${code}).`);
  e.code = code;
  e.remote = true;
  if (typeof header.error === 'string') e.detail = header.error.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
  return e;
}

function encodeHead(header, payloadLength) {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  if (json.length > MAX_HEADER) throw new Error('storage message header too large');
  if (payloadLength > MAX_CHUNK) throw new Error('storage message too large');
  const pre = Buffer.allocUnsafe(8);
  pre.writeUInt32BE(json.length, 0);
  pre.writeUInt32BE(payloadLength, 4);
  return Buffer.concat([pre, json]);
}

// Hands one frame to the stream. Resolves once the stream has taken every slice (backpressure);
// onProgress runs after each slice so slow links still count as "active".
function writeFrame(stream, head, payload, onProgress) {
  return new Promise((resolve, reject) => {
    let left = 1 + Math.ceil(payload.length / SLICE);
    let failed = false;
    const done = (err) => {
      if (failed) return;
      if (err) {
        failed = true;
        reject(connError(err.message || 'connection closed'));
        return;
      }
      if (onProgress) onProgress();
      if (--left === 0) resolve();
    };
    if (stream.destroyed || stream.writableEnded) {
      done(new Error('connection closed'));
      return;
    }
    stream.write(head, done);
    for (let off = 0; off < payload.length; off += SLICE) stream.write(payload.subarray(off, off + SLICE), done);
  });
}

// writeFrame that also gives up when the stream closes first (a Duplex may never call back then).
function writeOrClose(stream, head, payload) {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(connError('connection closed'));
    stream.once('close', onClose);
    writeFrame(stream, head, payload)
      .then(resolve, reject)
      .finally(() => stream.off('close', onClose));
  });
}

// Cuts frames out of incoming data without re-copying everything on every small piece.
class FrameParser {
  constructor() {
    this.chunks = [];
    this.length = 0;
    this.head = null;
  }

  push(buf) {
    if (!buf.length) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  take(n) {
    this.length -= n;
    if (n === 0) return EMPTY;
    const first = this.chunks[0];
    if (first.length >= n) {
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - off);
      c.copy(out, off, 0, k);
      off += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    return out;
  }

  // -> { header, payload } | null; throws on malformed input.
  next() {
    if (!this.head) {
      if (this.length < 8) return null;
      const pre = this.take(8);
      const headerLength = pre.readUInt32BE(0);
      const payloadLength = pre.readUInt32BE(4);
      if (headerLength < 2 || headerLength > MAX_HEADER) throw connError('bad storage message');
      if (payloadLength > MAX_CHUNK) throw connError('storage message too large');
      this.head = { headerLength, payloadLength };
    }
    const { headerLength, payloadLength } = this.head;
    if (this.length < headerLength + payloadLength) return null;
    this.head = null;
    let header;
    try {
      header = JSON.parse(this.take(headerLength).toString('utf8'));
    } catch {
      throw connError('bad storage message');
    }
    if (!header || typeof header !== 'object' || Array.isArray(header) || !Number.isSafeInteger(header.id) || header.id < 0) {
      throw connError('bad storage message');
    }
    return { header, payload: this.take(payloadLength) };
  }
}

// Renter side of one tunnel: request(header, payload) -> Promise<{ header, payload }>.
// Fails every pending request with code 'CONN' when the tunnel breaks or the host stops answering.
class Connection extends EventEmitter {
  constructor(stream, { idleTimeoutMs = 90000 } = {}) {
    super();
    this.stream = stream;
    this.parser = new FrameParser();
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.error = null;
    this.lastActivity = Date.now();
    this.lastUsed = Date.now();
    stream.on('data', (d) => this.onData(d));
    stream.on('error', (e) => this.fail(connError(e.message || 'connection failed')));
    stream.on('end', () => this.fail(connError('the storage host closed the connection')));
    stream.on('close', () => this.fail(connError('connection closed')));
    stream.resume();
    this.timer = setInterval(() => {
      if (this.pending.size && Date.now() - this.lastActivity > idleTimeoutMs) this.fail(connError('the storage host stopped answering'));
    }, Math.min(5000, idleTimeoutMs));
    this.timer.unref();
  }

  get busy() {
    return this.pending.size > 0;
  }

  request(header, payload = EMPTY) {
    if (this.closed) return Promise.reject(this.error);
    const id = this.nextId++;
    let head;
    try {
      head = encodeHead({ ...header, id }, payload.length);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!this.pending.size) this.lastActivity = Date.now();
    this.lastUsed = Date.now();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      writeFrame(this.stream, head, payload, () => {
        this.lastActivity = Date.now();
      }).catch((e) => this.fail(e));
    });
  }

  onData(d) {
    this.lastActivity = Date.now();
    this.lastUsed = this.lastActivity;
    try {
      this.parser.push(d);
      let msg;
      while (!this.closed && (msg = this.parser.next()) !== null) {
        const p = this.pending.get(msg.header.id);
        if (!p) throw connError('unexpected answer from the storage host');
        this.pending.delete(msg.header.id);
        if (msg.header.ok === true) p.resolve(msg);
        else p.reject(remoteError(msg.header));
      }
    } catch (e) {
      this.fail(e.code === 'CONN' ? e : connError(e.message));
    }
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    this.error = err;
    clearInterval(this.timer);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.stream.destroy();
    this.emit('close', err);
  }

  close() {
    this.fail(connError('connection closed'));
  }
}

// Host side: answers requests on `stream`, one at a time and in order, until the tunnel closes.
// handler(header, payload) -> { header?, payload? }; errors made with hostError() go back to the
// renter, anything else is logged here and reported as a generic 'IO' error.
async function serve(stream, handler, { log = () => {}, idleMs = 10 * 60 * 1000 } = {}) {
  const parser = new FrameParser();
  stream.on('error', () => {}); // surfaced through the read loop below
  // a renter that went silent (closes idle tunnels itself after 2 minutes) doesn't hold one forever
  const idle = setTimeout(() => stream.destroy(), idleMs);
  idle.unref();
  let ended = false;
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      idle.refresh();
      parser.push(chunk);
      let msg;
      while ((msg = parser.next()) !== null) {
        const id = msg.header.id;
        let header;
        let payload = EMPTY;
        try {
          const r = (await handler(msg.header, msg.payload)) || {};
          header = { ...r.header, id, ok: true };
          payload = r.payload || EMPTY;
        } catch (e) {
          if (!e.expose) log(`request failed: ${e.message}`);
          header = e.expose ? { id, ok: false, code: e.code, error: e.message } : { id, ok: false, code: 'IO', error: 'storage error' };
          payload = EMPTY;
        }
        await writeOrClose(stream, encodeHead(header, payload.length), payload);
        idle.refresh();
      }
    }
    ended = true;
  } catch (e) {
    if (e.message !== 'connection closed' && !QUIET_CODES.has(e.code)) log(`tunnel closed: ${e.message}`);
  } finally {
    clearTimeout(idle);
    if (ended && !stream.destroyed) {
      // the renter finished cleanly: let the last answers reach it before closing
      stream.end();
      setTimeout(() => stream.destroy(), 10000).unref();
    } else {
      stream.destroy();
    }
  }
}

module.exports = {
  VERSION,
  MAX_HEADER,
  MAX_CHUNK,
  MAX_HAS,
  MIN_BLOB_COST,
  isChunkId,
  sha256hex,
  blobCost,
  connError,
  hostError,
  remoteError,
  encodeHead,
  FrameParser,
  Connection,
  serve,
};
