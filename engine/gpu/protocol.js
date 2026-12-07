'use strict';
// Wire format inside a 'gpu' tunnel, after the host's {"ok":true} status line. One job per tunnel:
//   renter -> host  {"v":1,"demo":"fractal"}\n
//   host -> renter  {"ok":true,"result":{"image":"data:image/png;base64,...","text":"...","gpuSeconds":0.42}}\n
//              or   {"ok":false,"error":"...","retry":true}\n        (retry: worth trying again soon)
// then the host ends the stream.
const VERSION = 1;
const DEMOS = ['fractal', 'speedtest'];
const MAX_REQUEST_BYTES = 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_CHARS = 6 * 1024 * 1024;
const MAX_TEXT = 300;
const MAX_GPU_SECONDS = 300;
const PNG_DATA_URL = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/;

function fail(message, retry = false) {
  const e = new Error(message);
  if (retry) e.retry = true;
  return e;
}

// Reads one '\n'-terminated line (without the '\n') in paused mode; anything after it is put back.
// Fails after `timeoutMs` without any incoming data, or after `maxMs` in total.
function readLine(stream, { maxBytes, timeoutMs, maxMs = timeoutMs, timeoutMessage = 'timed out' }) {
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

function writeLine(stream, value) {
  if (stream.destroyed || !stream.writable) return false;
  stream.write(`${JSON.stringify(value)}\n`);
  return true;
}

// Host side: accept only {"v":1,"demo":<known demo>}.
function parseRequest(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    throw fail('Bad GPU request.');
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw fail('Bad GPU request.');
  if (Object.keys(msg).some((k) => k !== 'v' && k !== 'demo')) throw fail('Bad GPU request.');
  if (msg.v !== VERSION) throw fail('This GPU host runs a different FastCompute version.');
  if (!DEMOS.includes(msg.demo)) throw fail('Unknown GPU job.');
  return { demo: msg.demo };
}

// Both sides: a job result is { text, gpuSeconds, image? } with image a PNG data URL (required for 'fractal').
function cleanResult(r, demo) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw fail('The GPU sent a bad result.');
  const gpuSeconds = r.gpuSeconds;
  if (typeof gpuSeconds !== 'number' || !Number.isFinite(gpuSeconds) || gpuSeconds < 0 || gpuSeconds > MAX_GPU_SECONDS) {
    throw fail('The GPU sent a bad result.');
  }
  if (typeof r.text !== 'string') throw fail('The GPU sent a bad result.');
  const out = { text: r.text.slice(0, MAX_TEXT), gpuSeconds };
  if (r.image !== undefined || demo === 'fractal') {
    if (typeof r.image !== 'string' || r.image.length > MAX_IMAGE_CHARS || !PNG_DATA_URL.test(r.image)) {
      throw fail('The GPU sent a bad picture.');
    }
    out.image = r.image;
  }
  return out;
}

module.exports = {
  VERSION, DEMOS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, MAX_IMAGE_CHARS, fail, readLine, writeLine, parseRequest, cleanResult,
};
