'use strict';
// Wire format inside a 'gpu' tunnel, after the host's {"ok":true} status line. One job per tunnel:
//   renter -> host  {"v":1,"demo":"fractal"}\n
//   host -> renter  {"ok":true,"result":{"image":"data:image/png;base64,...","text":"...","gpuSeconds":0.42}}\n
//              or   {"ok":false,"error":"...","retry":true}\n        (retry: worth trying again soon)
// then the host ends the stream.
//
// A custom job (the renter's own WGSL program) is one JSON header line plus raw bytes:
//   renter -> host  {"v":1,"job":"custom","codeBytes":N,"workgroups":[x,y,z],"passes":P,
//                    "buffers":[{"size":S,"data":true,"read":true},...]}\n
//                   then N bytes of UTF-8 program text, then S bytes for every buffer with "data":true
//                   (in binding order)
//   host -> renter  {"ok":true,"result":{"text":"...","gpuSeconds":0.42,"outputs":[S,...]}}\n
//                   then the bytes of every buffer with "read":true (in binding order)
//              or   {"ok":false,"error":"...","retry":true}\n
// The host checks every number in the header before it reads or makes room for the bytes.
// Blender: {"v":1,"job":"blender","backend":"CUDA"|"ONEAPI","size":N} + N bytes of
// camera-space triangles (never a .blend file). The reply has the same shape as a fractal.
const VERSION = 1;
const DEMOS = ['fractal', 'speedtest'];
const MAX_REQUEST_BYTES = 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_CHARS = 6 * 1024 * 1024;
const MAX_TEXT = 300;
const MAX_GPU_SECONDS = 300;
const PNG_DATA_URL = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/;
const BLENDER_BACKENDS = ['CUDA', 'ONEAPI'];
const MAX_SCENE_BYTES = 4 + 8192 * 48;
const MAX_PREVIEW_SECONDS = 60;
const BLENDER_OFF = 'This host is not sharing that Blender device. Check the graphics card again.';

const MIB = 1024 * 1024;
const JOB_LIMITS = Object.freeze({
  maxBuffers: 8,
  maxBufferBytes: 16 * MIB,
  maxTotalBytes: 32 * MIB,
  maxCodeChars: 65536,
  maxWorkgroups: 65535,
  maxPasses: 1000,
});
// one UTF-16 character is at most 3 bytes of UTF-8
const MAX_CODE_BYTES = JOB_LIMITS.maxCodeChars * 3;
// What the host says when the graphics card stopped (or froze) during a custom job.
const GPU_STOPPED = 'The graphics card stopped: one step of your program took too long. Use more passes with fewer workgroups.';
const JOB_KEYS = ['v', 'job', 'codeBytes', 'workgroups', 'passes', 'buffers'];
const BUFFER_KEYS = ['size', 'data', 'read'];

function fail(message, retry = false) {
  const e = new Error(message);
  if (retry) e.retry = true;
  return e;
}

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const num = (n) => n.toLocaleString('en-US');

// Reads one '\n'-terminated line (without the '\n') in paused mode; anything after it is put back.
// Fails after `timeoutMs` without any incoming data, or after `maxMs` in total.
// onData (optional) is called for every piece of incoming data.
function readLine(stream, { maxBytes, timeoutMs, maxMs = timeoutMs, timeoutMessage = 'timed out', onData }) {
  return new Promise((resolve, reject) => {
    if (stream.destroyed || stream.readableEnded) {
      reject(fail('connection closed'));
      return;
    }
    const parts = [];
    let size = 0;
    let done = false;
    const finish = (err, line) => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      clearTimeout(cap);
      stream.off('readable', onReadable);
      stream.off('error', onError);
      stream.off('end', onClosed);
      stream.off('close', onClosed);
      if (err) reject(err);
      else resolve(line);
    };
    const onReadable = () => {
      let chunk;
      while (!done && (chunk = stream.read()) !== null) {
        idle.refresh();
        if (onData) onData();
        const nl = chunk.indexOf(10);
        if (nl < 0) {
          size += chunk.length;
          if (size > maxBytes) return finish(fail('message too large'));
          parts.push(chunk);
          continue;
        }
        if (size + nl > maxBytes) return finish(fail('message too large'));
        parts.push(chunk.subarray(0, nl));
        if (nl + 1 < chunk.length) stream.unshift(chunk.subarray(nl + 1));
        return finish(null, Buffer.concat(parts).toString('utf8'));
      }
    };
    const onError = (e) => finish(e);
    const onClosed = () => finish(fail('connection closed'));
    const idle = setTimeout(() => finish(fail(timeoutMessage)), timeoutMs);
    const cap = setTimeout(() => finish(fail(timeoutMessage)), maxMs);
    stream.on('readable', onReadable);
    stream.on('error', onError);
    stream.on('end', onClosed);
    stream.on('close', onClosed);
    onReadable();
  });
}

// Fills the byte arrays in `targets` one after another with exactly that many incoming bytes, in
// paused mode; anything after them is put back. Same time limits as readLine.
function readBytes(stream, targets, { timeoutMs, maxMs = timeoutMs, timeoutMessage = 'timed out', onData }) {
  return new Promise((resolve, reject) => {
    let t = 0;
    let off = 0;
    const skipFull = () => {
      while (t < targets.length && off >= targets[t].length) {
        t++;
        off = 0;
      }
    };
    skipFull();
    if (t >= targets.length) {
      resolve();
      return;
    }
    if (stream.destroyed || stream.readableEnded) {
      reject(fail('connection closed'));
      return;
    }
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      clearTimeout(cap);
      stream.off('readable', onReadable);
      stream.off('error', onError);
      stream.off('end', onClosed);
      stream.off('close', onClosed);
      if (err) reject(err);
      else resolve();
    };
    const onReadable = () => {
      let chunk;
      while (!done && (chunk = stream.read()) !== null) {
        idle.refresh();
        if (onData) onData();
        let pos = 0;
        while (pos < chunk.length && t < targets.length) {
          const target = targets[t];
          const n = Math.min(target.length - off, chunk.length - pos);
          target.set(chunk.subarray(pos, pos + n), off);
          off += n;
          pos += n;
          skipFull();
        }
        if (t >= targets.length) {
          if (pos < chunk.length) stream.unshift(chunk.subarray(pos));
          finish(null);
          return;
        }
      }
    };
    const onError = (e) => finish(e);
    const onClosed = () => finish(fail('connection closed'));
    const idle = setTimeout(() => finish(fail(timeoutMessage)), timeoutMs);
    const cap = setTimeout(() => finish(fail(timeoutMessage)), maxMs);
    stream.on('readable', onReadable);
    stream.on('error', onError);
    stream.on('end', onClosed);
    stream.on('close', onClosed);
    onReadable();
  });
}

function writeLine(stream, value) {
  if (stream.destroyed || !stream.writable) return false;
  stream.write(`${JSON.stringify(value)}\n`);
  return true;
}

// Host side: accept {"v":1,"demo":<known demo>} -> { demo }, or a custom job header -> { job }.
function parseRequest(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    throw fail('Bad GPU request.');
  }
  if (!isObject(msg)) throw fail('Bad GPU request.');
  if (msg.job === 'blender') {
    if (msg.v !== VERSION || Object.keys(msg).some((k) => !['v', 'job', 'backend', 'size'].includes(k))
      || !BLENDER_BACKENDS.includes(msg.backend)) throw fail('Bad GPU request.');
    checkSceneSize(msg.size);
    return { blender: { backend: msg.backend, size: msg.size } };
  }
  if (Object.prototype.hasOwnProperty.call(msg, 'job')) return { job: parseJobHeader(msg) };
  if (Object.keys(msg).some((k) => k !== 'v' && k !== 'demo')) throw fail('Bad GPU request.');
  if (msg.v !== VERSION) throw fail('This GPU host runs a different FastCompute version.');
  if (!DEMOS.includes(msg.demo)) throw fail('Unknown GPU job.');
  return { demo: msg.demo };
}

function checkSceneSize(size) {
  if (!Number.isInteger(size) || size < 52 || size > MAX_SCENE_BYTES || (size - 4) % 48) {
    throw fail('A Blender preview needs 1 to 8,192 triangles.');
  }
}

// Little-endian float32: horizontal field of view (radians), then XYZ x 3 and linear RGB per face.
function checkScene(scene) {
  if (!Buffer.isBuffer(scene)) throw fail('The Blender preview needs a mesh.');
  checkSceneSize(scene.length);
  const angle = scene.readFloatLE(0);
  if (!(angle >= 0.05 && angle <= 3.1)) throw fail('Use a perspective camera with a normal lens.');
  for (let i = 4; i < scene.length; i += 4) {
    const n = scene.readFloatLE(i);
    const color = (i - 4) % 48 >= 36;
    if (!Number.isFinite(n) || (color ? n < 0 || n > 1 : Math.abs(n) > 100000)) {
      throw fail('The Blender mesh has invalid positions or colors.');
    }
  }
  return scene;
}

function checkWorkgroups(w) {
  const wrong = `workgroups must be 1 to 3 whole numbers from 1 to ${num(JOB_LIMITS.maxWorkgroups)}, like [64] or [16, 16].`;
  if (!Array.isArray(w) || w.length < 1 || w.length > 3) throw fail(wrong);
  const out = [1, 1, 1];
  w.forEach((n, i) => {
    if (!Number.isInteger(n) || n < 1 || n > JOB_LIMITS.maxWorkgroups) throw fail(wrong);
    out[i] = n;
  });
  return out;
}

function checkPasses(p) {
  if (!Number.isInteger(p) || p < 1 || p > JOB_LIMITS.maxPasses) {
    throw fail(`passes must be a whole number from 1 to ${num(JOB_LIMITS.maxPasses)}.`);
  }
  return p;
}

function checkBufferCount(n) {
  if (n > JOB_LIMITS.maxBuffers) throw fail(`Your GPU job can use at most ${JOB_LIMITS.maxBuffers} buffers.`);
  if (n < 1) throw fail(`Your GPU job needs 1 to ${JOB_LIMITS.maxBuffers} buffers.`);
}

function checkBufferSize(size, i) {
  if (!Number.isInteger(size) || size < 4 || size > JOB_LIMITS.maxBufferBytes || size % 4 !== 0) {
    throw fail(`Buffer ${i} must be 4 bytes to 16 MB (${num(JOB_LIMITS.maxBufferBytes)} bytes) long, in steps of 4 bytes.`);
  }
}

function checkTotal(total) {
  if (total > JOB_LIMITS.maxTotalBytes) {
    throw fail(`All buffers together can be at most 32 MB (${num(JOB_LIMITS.maxTotalBytes)} bytes).`);
  }
}

const CODE_TOO_LONG = `Your GPU program is too long. The most is ${num(JOB_LIMITS.maxCodeChars)} characters.`;

// Checks a custom job before it is sent (renter) or run (app); throws a plain message for the
// first problem. Returns { code, workgroups: [x, y, z], passes, buffers: [{ size, read, data? }] }
// with data a Uint8Array (a Buffer stays a Buffer). Other fields of `job` are ignored.
function checkJob(job) {
  if (!isObject(job)) throw fail('Your GPU job is missing.');
  const { code } = job;
  if (typeof code !== 'string' || !code.trim()) throw fail('Your GPU program is empty.');
  if (code.length > JOB_LIMITS.maxCodeChars) throw fail(CODE_TOO_LONG);
  const workgroups = checkWorkgroups(job.workgroups);
  const passes = checkPasses(job.passes === undefined ? 1 : job.passes);
  if (!Array.isArray(job.buffers)) throw fail(`Your GPU job needs 1 to ${JOB_LIMITS.maxBuffers} buffers.`);
  checkBufferCount(job.buffers.length);
  let total = 0;
  const buffers = job.buffers.map((b, i) => {
    if (!isObject(b)) throw fail(`Buffer ${i} is not set up right.`);
    let data = b.data;
    if (data instanceof ArrayBuffer) data = new Uint8Array(data);
    else if (ArrayBuffer.isView(data) && !(data instanceof Uint8Array)) data = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data !== undefined && data !== null && !(data instanceof Uint8Array)) throw fail(`Buffer ${i}: data must be bytes.`);
    if (data === null) data = undefined;
    if (b.size === undefined && !data) throw fail(`Buffer ${i} needs a size or starting data.`);
    const size = b.size === undefined ? data.length : b.size;
    checkBufferSize(size, i);
    if (data && data.length !== size) {
      throw fail(`Buffer ${i}: the starting data must be exactly as long as its size (${num(size)} bytes).`);
    }
    if (b.read !== undefined && typeof b.read !== 'boolean') throw fail(`Buffer ${i}: read must be true or false.`);
    total += size;
    const out = { size, read: b.read !== false };
    if (data) out.data = data;
    return out;
  });
  checkTotal(total);
  return { code, workgroups, passes, buffers };
}

// Host side: the header of a custom job. Every limit is checked here, before any bytes are read.
function parseJobHeader(msg) {
  if (Object.keys(msg).some((k) => !JOB_KEYS.includes(k))) throw fail('Bad GPU request.');
  if (msg.v !== VERSION) throw fail('This GPU host runs a different FastCompute version.');
  if (msg.job !== 'custom') throw fail('Unknown GPU job.');
  if (!Number.isInteger(msg.codeBytes) || msg.codeBytes < 1) throw fail('Your GPU program is empty.');
  if (msg.codeBytes > MAX_CODE_BYTES) throw fail(CODE_TOO_LONG);
  const workgroups = checkWorkgroups(msg.workgroups);
  const passes = checkPasses(msg.passes);
  if (!Array.isArray(msg.buffers)) throw fail('Bad GPU request.');
  checkBufferCount(msg.buffers.length);
  let total = 0;
  const buffers = msg.buffers.map((b, i) => {
    if (!isObject(b)) throw fail('Bad GPU request.');
    const keys = Object.keys(b);
    if (keys.length !== BUFFER_KEYS.length || keys.some((k) => !BUFFER_KEYS.includes(k))) throw fail('Bad GPU request.');
    if (typeof b.data !== 'boolean' || typeof b.read !== 'boolean') throw fail('Bad GPU request.');
    checkBufferSize(b.size, i);
    total += b.size;
    return { size: b.size, data: b.data, read: b.read };
  });
  checkTotal(total);
  return { codeBytes: msg.codeBytes, workgroups, passes, buffers };
}

// Host side: the program text of a custom job (UTF-8 bytes) -> string.
function decodeCode(bytes) {
  let code;
  try {
    code = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw fail('Your GPU program must be plain text.');
  }
  if (!code.trim()) throw fail('Your GPU program is empty.');
  if (code.length > JOB_LIMITS.maxCodeChars) throw fail(CODE_TOO_LONG);
  return code;
}

function cleanSeconds(r) {
  const { gpuSeconds } = r;
  if (typeof gpuSeconds !== 'number' || !Number.isFinite(gpuSeconds) || gpuSeconds < 0 || gpuSeconds > MAX_GPU_SECONDS) {
    throw fail('The GPU sent a bad result.');
  }
  if (typeof r.text !== 'string') throw fail('The GPU sent a bad result.');
  return { text: r.text.slice(0, MAX_TEXT), gpuSeconds };
}

// Both sides: a job result is { text, gpuSeconds, image? } with image a PNG data URL.
function cleanResult(r, demo) {
  if (!isObject(r)) throw fail('The GPU sent a bad result.');
  const out = cleanSeconds(r);
  if (r.image !== undefined || demo === 'fractal' || demo === 'blender') {
    if (typeof r.image !== 'string' || r.image.length > MAX_IMAGE_CHARS || !PNG_DATA_URL.test(r.image)) {
      throw fail('The GPU sent a bad picture.');
    }
    if (demo === 'blender') {
      if (out.gpuSeconds > MAX_PREVIEW_SECONDS) throw fail('The GPU sent a bad render time.');
      const encoded = r.image.slice('data:image/png;base64,'.length);
      const png = Buffer.from(encoded, 'base64');
      if (png.length < 45 || png.length > 1024 * 1024 || png.toString('base64') !== encoded
        || png.readUInt32BE(8) !== 13 || png.toString('latin1', 12, 16) !== 'IHDR'
        || png.readUInt32BE(16) !== 512 || png.readUInt32BE(20) !== 512
        || png.subarray(-12).toString('hex') !== '0000000049454e44ae426082') {
        throw fail('The GPU sent a bad Blender picture.');
      }
    }
    out.image = r.image;
  }
  return out;
}

// The sizes of the buffers a custom job sends back (the ones with read: true), in binding order.
const readSizes = (buffers) => buffers.filter((b) => b.read).map((b) => b.size);

// Structured clone copies the whole backing buffer, not just the job's slice.
function ownBytes(u) {
  if (!(u instanceof Uint8Array)) throw fail('The GPU sent a bad buffer.');
  return u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? u : new Uint8Array(u);
}

// Host side: the app's answer to a custom job -> { outputs: Buffer[], text, gpuSeconds }.
function cleanJobResult(r, buffers) {
  if (!isObject(r)) throw fail('The GPU sent a bad result.');
  const out = cleanSeconds(r);
  const sizes = readSizes(buffers);
  if (!Array.isArray(r.outputs) || r.outputs.length !== sizes.length) throw fail('The GPU sent a bad result.');
  out.outputs = r.outputs.map((o, i) => {
    const u = o instanceof ArrayBuffer ? new Uint8Array(o) : o;
    if (!(u instanceof Uint8Array) || u.byteLength !== sizes[i]) throw fail('The GPU sent a bad result.');
    return Buffer.from(u.buffer, u.byteOffset, u.byteLength);
  });
  return out;
}

// Renter side: the result line of a custom job, before its bytes -> { text, gpuSeconds }.
function cleanJobAnswer(r, sizes) {
  if (!isObject(r)) throw fail('The GPU sent a bad result.');
  const out = cleanSeconds(r);
  if (!Array.isArray(r.outputs) || r.outputs.length !== sizes.length || r.outputs.some((n, i) => n !== sizes[i])) {
    throw fail('The GPU sent a bad result.');
  }
  return out;
}

module.exports = {
  VERSION,
  DEMOS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  MAX_IMAGE_CHARS,
  MAX_GPU_SECONDS,
  BLENDER_BACKENDS,
  BLENDER_OFF,
  MAX_SCENE_BYTES,
  MAX_PREVIEW_SECONDS,
  checkScene,
  JOB_LIMITS,
  GPU_STOPPED,
  fail,
  readLine,
  readBytes,
  writeLine,
  parseRequest,
  cleanResult,
  checkJob,
  decodeCode,
  readSizes,
  ownBytes,
  cleanJobResult,
  cleanJobAnswer,
};
