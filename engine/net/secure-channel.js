'use strict';
// End-to-end encrypted, mutually authenticated channel over any byte stream (Tor, TCP, ...).
//
// Handshake (length-prefixed JSON):
//   initiator -> responder  HELLO   { v, eph, id, nonce, purpose, kem? }
//   responder -> initiator  WELCOME { v, eph, id, nonce, kct?, sig } sig = Ed25519(responder, H || "responder")
//   initiator -> responder  AUTH    { sig }                         sig = Ed25519(initiator, H || "initiator")
// H = SHA-256(HELLO bytes || WELCOME bytes without sig). Keys = HKDF(X25519(eph, eph') [|| ML-KEM secret], salt H).
// Quantum-safe lock (V0.0.2.0): HELLO carries an ML-KEM-768 key (NIST FIPS 203) and WELCOME the ciphertext made
// with it, and both secrets go into the keys ("hybrid", as in Chrome and Signal), so traffic recorded today can not be
// opened later by a quantum computer. Both fields are inside H, which both sides sign, so nobody in the middle can
// remove them. An app without ML-KEM (FastCompute before V0.0.2.0, or Node older than 24.7) leaves them out and the
// channel uses X25519 alone, as before.
// Afterwards every frame is AES-256-GCM with a per-direction key and counter nonce. (Not ChaCha20:
// Electron's crypto library does not offer it to Node code, and AES-GCM is hardware-accelerated anyway.)
// Frame plaintext: 1 type byte (0 = data, 1 = end) + payload.
const crypto = require('node:crypto');
const { Duplex } = require('node:stream');
const { devicePublicKey } = require('../identity');

const VERSION = 2;
const CIPHER = 'aes-256-gcm';
const KEM = 'ml-kem-768';
const MAX_FRAME = 64 * 1024;
const MAX_PAYLOAD = MAX_FRAME - 64;
// A host TCP read can contain multiple SSH packets (including the desktop screen).
// Allow a 32 KiB channel packet plus SSH overhead through authentication without
// waiting for the rest of a 64 KiB burst. Keep bulk tunnels at their usual size.
const SSH_REPLY_PAYLOAD = 33 * 1024;
const MAX_HANDSHAKE = 8 * 1024;
const TAG = 16;
// The writer waits for the socket to drain only once this much is queued in it.
const SEND_BUFFER = 256 * 1024;

// Collects incoming chunks and cuts length-prefixed frames out of them without re-copying
// the whole buffer on every chunk (Tor delivers data in many small pieces).
class FrameReader {
  constructor(limit) {
    this.limit = limit;
    this.chunks = [];
    this.length = 0;
  }

  push(chunk) {
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  next() {
    if (this.length < 4) return null;
    const first = this.chunks[0];
    const len = first.length >= 4 ? first.readUInt32BE(0) : this.peek(4).readUInt32BE(0);
    if (len > this.limit) throw new Error('frame too large');
    if (this.length < 4 + len) return null;
    this.take(4);
    return this.take(len);
  }

  peek(n) {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    for (const c of this.chunks) {
      off += c.copy(out, off, 0, Math.min(c.length, n - off));
      if (off === n) break;
    }
    return out;
  }

  take(n) {
    this.length -= n;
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
}

function frame(body) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

function nonceFor(counter) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(counter, 4);
  return n;
}

class SecureStream extends Duplex {
  constructor(socket, { sendKey, recvKey, reader, peer, purpose, pq = false, maxPayload = MAX_PAYLOAD }) {
    super({ allowHalfOpen: true });
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendCounter = 0n;
    this.recvCounter = 0n;
    this.reader = reader;
    this.peer = peer;
    this.purpose = purpose;
    this.pq = pq; // true: the quantum-safe lock (X25519 + ML-KEM-768) is on
    this.ended = false;
    this.drainWait = null;

    this.onData = (chunk) => {
      try {
        this.reader.push(chunk);
        this.drainFrames();
      } catch (e) {
        this.destroy(e);
      }
    };
    socket.on('data', this.onData);
    socket.on('end', () => {
      if (!this.ended) this.destroy(new Error('connection closed'));
    });
    socket.on('error', (e) => this.destroy(e));
    socket.on('close', () => {
      if (!this.destroyed && !this.ended) this.destroy(new Error('connection closed'));
    });
    // bytes that arrived together with the last handshake message
    queueMicrotask(() => {
      try {
        this.drainFrames();
      } catch (e) {
        this.destroy(e);
      }
    });
  }

  drainFrames() {
    let f;
    while (!this.ended && !this.destroyed && (f = this.reader.next()) !== null) {
      if (f.length < TAG + 1) throw new Error('bad frame');
      const decipher = crypto.createDecipheriv(CIPHER, this.recvKey, nonceFor(this.recvCounter++), { authTagLength: TAG });
      decipher.setAuthTag(f.subarray(f.length - TAG));
      const plain = decipher.update(f.subarray(0, f.length - TAG));
      decipher.final();
      if (plain[0] === 1) {
        this.ended = true;
        this.push(null);
        return;
      }
      // keep decrypting what is already buffered, but stop reading the socket until _read
      if (plain.length > 1 && !this.push(plain.subarray(1))) this.socket.pause();
    }
  }

  // One frame from one or more plaintext pieces (small writes are coalesced into one frame).
  seal(type, pieces) {
    const cipher = crypto.createCipheriv(CIPHER, this.sendKey, nonceFor(this.sendCounter++), { authTagLength: TAG });
    const parts = [null, cipher.update(Buffer.from([type]))];
    let len = 1 + TAG;
    for (const p of pieces) {
      const c = cipher.update(p);
      parts.push(c);
      len += c.length;
    }
    cipher.final();
    parts.push(cipher.getAuthTag());
    parts[0] = Buffer.alloc(4);
    parts[0].writeUInt32BE(len);
    return Buffer.concat(parts, 4 + len);
  }

  // Seals the buffers into frames and hands them to the socket.
  // Backpressure: the write completes on the next tick while the socket holds at most
  // SEND_BUFFER bytes, otherwise once the socket has drained.
  send(bufs, callback) {
    try {
      let pieces = [];
      let size = 0;
      for (let b of bufs) {
        while (b.length) {
          const n = Math.min(b.length, this.maxPayload - size);
          pieces.push(n === b.length ? b : b.subarray(0, n));
          size += n;
          b = b.subarray(n);
          if (size === this.maxPayload) {
            this.socket.write(this.seal(0, pieces));
            pieces = [];
            size = 0;
          }
        }
      }
      if (size) this.socket.write(this.seal(0, pieces));
    } catch (e) {
      callback(e);
      return;
    }
    if (this.socket.writableLength <= SEND_BUFFER) {
      // completing on the next tick lets writes made in the same tick reach _writev together
      process.nextTick(callback);
      return;
    }
    const onDrain = () => {
      this.drainWait = null;
      this.socket.off('close', onClose);
      callback();
    };
    const onClose = () => {
      this.drainWait = null;
      this.socket.off('drain', onDrain);
      callback(new Error('connection closed'));
    };
    this.drainWait = { onDrain, onClose };
    this.socket.once('drain', onDrain);
    this.socket.once('close', onClose);
  }

  _write(chunk, _enc, callback) {
    this.send([chunk], callback);
  }

  _writev(chunks, callback) {
    this.send(chunks.map((c) => c.chunk), callback);
  }

  _final(callback) {
    try {
      this.socket.write(this.seal(1, []));
      this.socket.end();
      callback();
    } catch (e) {
      callback(e);
    }
  }

  _read() {
    this.socket.resume();
  }

  _destroy(err, callback) {
    this.socket.off('data', this.onData);
    if (this.drainWait) {
      this.socket.off('drain', this.drainWait.onDrain);
      this.socket.off('close', this.drainWait.onClose);
      this.drainWait = null;
    }
    this.socket.destroy();
    callback(err);
  }
}

// Reads exactly one length-prefixed handshake message.
function readMessage(socket, reader, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
      if (err) reject(err);
      else resolve(value);
    };
    const tryParse = () => {
      try {
        const f = reader.next();
        if (f) done(null, f);
      } catch (e) {
        done(e);
      }
    };
    const onData = (chunk) => {
      reader.push(chunk);
      tryParse();
    };
    const onErr = (e) => done(e);
    const onClose = () => done(new Error('connection closed during handshake'));
    const timer = setTimeout(() => done(new Error('handshake timed out')), timeoutMs);
    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
    socket.resume();
    tryParse();
    // the peer may have gone away while we were busy (e.g. during authorize)
    if (socket.destroyed) onClose();
  });
}

function parseJson(buf) {
  const v = JSON.parse(buf.toString('utf8'));
  if (!v || typeof v !== 'object') throw new Error('bad handshake');
  return v;
}

function ephemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') };
}

function x25519Public(b64) {
  const raw = Buffer.from(String(b64), 'base64');
  if (raw.length !== 32) throw new Error('bad key');
  return crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]), format: 'der', type: 'spki' });
}

function deriveKeys(myEph, theirEphB64, transcriptHash, pqSecret = null) {
  const shared = crypto.diffieHellman({ privateKey: myEph.privateKey, publicKey: x25519Public(theirEphB64) });
  const ikm = pqSecret ? Buffer.concat([shared, pqSecret]) : shared;
  const info = pqSecret ? 'fastcompute channel v3 x25519+ml-kem-768' : 'fastcompute channel v2';
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, transcriptHash, Buffer.from(info), 64));
  return { i2r: okm.subarray(0, 32), r2i: okm.subarray(32, 64) };
}

// ML-KEM needs Node 24.7+ (FastCompute's Electron has it). Checked once, with a full round.
let kemOk = null;
function kemAvailable() {
  if (kemOk === null) {
    kemOk = false;
    if (typeof crypto.encapsulate === 'function' && typeof crypto.decapsulate === 'function') {
      try {
        const k = crypto.generateKeyPairSync(KEM);
        const e = crypto.encapsulate(k.publicKey);
        kemOk = crypto.decapsulate(k.privateKey, e.ciphertext).equals(e.sharedKey);
      } catch {
        kemOk = false;
      }
    }
  }
  return kemOk;
}

function kemPublic(b64) {
  let key;
  try {
    key = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new Error('bad hello');
  }
  if (key.asymmetricKeyType !== KEM) throw new Error('bad hello');
  return key;
}

const sign = (key, hash, role) => crypto.sign(null, Buffer.concat([hash, Buffer.from(role)]), key).toString('base64');
const verify = (pubB64, hash, role, sig) => {
  try {
    return crypto.verify(null, Buffer.concat([hash, Buffer.from(role)]), devicePublicKey(pubB64), Buffer.from(String(sig), 'base64'));
  } catch {
    return false;
  }
};

// identity = { publicKey: base64 Ed25519, privateKey: KeyObject }; pq: false = X25519 alone (like apps before V0.0.2.0)
function secureConnect(socket, opts) {
  return guarded(socket, () => connectHandshake(socket, opts));
}

// authorize(peerPublicKey, purpose) -> true | string (refusal reason); pq: false = ignore the ML-KEM key (like old apps)
function secureAccept(socket, opts) {
  return guarded(socket, () => acceptHandshake(socket, opts));
}

const ignore = () => {};

// Socket errors between handshake steps (e.g. while authorize() runs) or after a failed handshake
// must not crash the process; a failed handshake closes the socket.
async function guarded(socket, handshake) {
  socket.on('error', ignore);
  try {
    const stream = await handshake();
    socket.off('error', ignore);
    return stream;
  } catch (e) {
    if (!socket.writableEnded) socket.destroy();
    else setTimeout(() => socket.destroy(), 10000).unref();
    throw e;
  }
}

async function connectHandshake(socket, { identity, expectedPeer, purpose, timeoutMs = 60000, pq = true }) {
  const reader = new FrameReader(MAX_HANDSHAKE);
  const eph = ephemeral();
  const kem = pq && kemAvailable() ? crypto.generateKeyPairSync(KEM) : null;
  const helloObj = { v: VERSION, eph: eph.pub, id: identity.publicKey, nonce: crypto.randomBytes(16).toString('base64'), purpose };
  if (kem) helloObj.kem = kem.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const hello = Buffer.from(JSON.stringify(helloObj));
  socket.write(frame(hello));

  const welcomeRaw = await readMessage(socket, reader, timeoutMs);
  const welcome = parseJson(welcomeRaw);
  if (welcome.error) throw new Error(`host refused: ${welcome.error}`);
  if (welcome.v !== VERSION || welcome.id !== expectedPeer) throw new Error('connected to the wrong computer');
  const unsignedObj = { v: welcome.v, eph: welcome.eph, id: welcome.id, nonce: welcome.nonce };
  // An answer to an ML-KEM key nobody sent, or not text, is never right.
  if (welcome.kct !== undefined && (!kem || typeof welcome.kct !== 'string')) throw new Error('bad welcome');
  if (welcome.kct !== undefined) unsignedObj.kct = welcome.kct;
  const unsigned = Buffer.from(JSON.stringify(unsignedObj));
  const hash = crypto.createHash('sha256').update(hello).update(unsigned).digest();
  if (!verify(welcome.id, hash, 'responder', welcome.sig)) throw new Error('host failed the identity check');

  // (an older host answers without kct: it signed the HELLO with our key in it, so this was its own choice)
  let pqSecret = null;
  if (welcome.kct !== undefined) {
    try {
      pqSecret = crypto.decapsulate(kem.privateKey, Buffer.from(welcome.kct, 'base64'));
    } catch {
      throw new Error('bad welcome');
    }
  }
  socket.write(frame(Buffer.from(JSON.stringify({ sig: sign(identity.privateKey, hash, 'initiator') }))));
  const keys = deriveKeys(eph, welcome.eph, hash, pqSecret);
  reader.limit = MAX_FRAME + 64;
  return new SecureStream(socket, { sendKey: keys.i2r, recvKey: keys.r2i, reader, peer: welcome.id, purpose, pq: !!pqSecret });
}

async function acceptHandshake(socket, { identity, authorize, timeoutMs = 60000, pq = true }) {
  const reader = new FrameReader(MAX_HANDSHAKE);
  const helloRaw = await readMessage(socket, reader, timeoutMs);
  const hello = parseJson(helloRaw);
  if (hello.v !== VERSION || typeof hello.id !== 'string' || typeof hello.eph !== 'string') throw new Error('bad hello');
  if (hello.kem !== undefined && typeof hello.kem !== 'string') throw new Error('bad hello');
  const verdict = await authorize(hello.id, hello.purpose || {});
  if (verdict !== true) {
    socket.end(frame(Buffer.from(JSON.stringify({ error: typeof verdict === 'string' ? verdict : 'not allowed' }))));
    throw new Error(`refused: ${verdict}`);
  }

  const eph = ephemeral();
  const unsignedObj = { v: VERSION, eph: eph.pub, id: identity.publicKey, nonce: crypto.randomBytes(16).toString('base64') };
  let pqSecret = null;
  if (hello.kem !== undefined && pq && kemAvailable()) {
    const { sharedKey, ciphertext } = crypto.encapsulate(kemPublic(hello.kem));
    pqSecret = sharedKey;
    unsignedObj.kct = ciphertext.toString('base64');
  }
  const unsigned = Buffer.from(JSON.stringify(unsignedObj));
  const hash = crypto.createHash('sha256').update(helloRaw).update(unsigned).digest();
  socket.write(frame(Buffer.from(JSON.stringify({ ...unsignedObj, sig: sign(identity.privateKey, hash, 'responder') }))));

  const auth = parseJson(await readMessage(socket, reader, timeoutMs));
  if (!verify(hello.id, hash, 'initiator', auth.sig)) throw new Error('peer failed the identity check');
  const keys = deriveKeys(eph, hello.eph, hash, pqSecret);
  reader.limit = MAX_FRAME + 64;
  return new SecureStream(socket, {
    sendKey: keys.r2i, recvKey: keys.i2r, reader, peer: hello.id, purpose: hello.purpose || {}, pq: !!pqSecret,
    maxPayload: hello.purpose?.kind === 'ssh' ? SSH_REPLY_PAYLOAD : MAX_PAYLOAD,
  });
}

// After the handshake the responder sends one status line: {"ok":true} or {"ok":false,"message":"...","retry":true}
function sendStatus(stream, status) {
  stream.write(`${JSON.stringify(status)}\n`);
}

// Reads the status line in paused mode, so the stream is left ready for whoever reads next.
function readStatus(stream, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('readable', onReadable);
      stream.off('error', onErr);
      stream.off('end', onEnd);
    };
    const onReadable = () => {
      let chunk;
      while ((chunk = stream.read()) !== null) {
        buf = Buffer.concat([buf, chunk]);
        const nl = buf.indexOf(10);
        if (nl >= 0) {
          cleanup();
          const rest = buf.subarray(nl + 1);
          if (rest.length) stream.unshift(rest);
          try {
            resolve(JSON.parse(buf.subarray(0, nl).toString('utf8')));
          } catch {
            reject(new Error('bad status'));
          }
          return;
        }
        if (buf.length > 4096) {
          cleanup();
          reject(new Error('bad status'));
          return;
        }
      }
    };
    const onErr = (e) => {
      cleanup();
      reject(e);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('connection closed'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('the host did not answer'));
    }, timeoutMs);
    stream.on('readable', onReadable);
    stream.on('error', onErr);
    stream.on('end', onEnd);
  });
}

module.exports = { secureConnect, secureAccept, sendStatus, readStatus, kemAvailable };
