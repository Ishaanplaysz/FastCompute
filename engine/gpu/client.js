'use strict';
// Renter side of GPU sharing: sends one job through a 'gpu' tunnel and returns the result.
//
//   const client = new GpuClient({ openTunnel, log });
//   const { image, text, gpuSeconds } = await client.run(rental, 'fractal');   // image only for 'fractal'
//   const { outputs, text, gpuSeconds } = await client.runJob(rental, job);   // the renter's own WGSL program
//
// job = { code, workgroups: [x, y?, z?], passes?, buffers: [{ data?, size?, read? }, ...] } (see checkJob in
// protocol.js); outputs = one Buffer per buffer with read !== false, in binding order.
//
// openTunnel(rental, purpose) must resolve to the encrypted stream after the host's {"ok":true}.
// The run fails if nothing moves for 90 s (in either direction); a slow answer that keeps arriving
// (a ~1.2 MB picture over Tor) may take up to 5 min.
const {
  VERSION, DEMOS, MAX_RESPONSE_BYTES, fail, readLine, readBytes, writeLine, cleanResult, checkJob, readSizes, cleanJobAnswer,
} = require('./protocol');

const RESPONSE_TIMEOUT_MS = 90 * 1000;
const RESPONSE_MAX_MS = 5 * 60 * 1000;
const CLOSE_GRACE_MS = 10 * 1000;
const SEND_PIECE = 256 * 1024;

// Writes the byte arrays one piece at a time, each after the last one went out, so the time limit
// only runs out when the upload really stalls. Stops quietly when stopped() is true.
async function sendBytes(stream, parts, onProgress, stopped) {
  for (const part of parts) {
    for (let off = 0; off < part.length; off += SEND_PIECE) {
      if (stopped() || stream.destroyed || stream.writableEnded) return;
      await new Promise((resolve, reject) => {
        stream.write(part.subarray(off, Math.min(off + SEND_PIECE, part.length)), (err) => (err ? reject(err) : resolve()));
      });
      onProgress();
    }
  }
}

class GpuClient {
  constructor({ openTunnel, log = () => {}, timeoutMs = RESPONSE_TIMEOUT_MS, maxMs = RESPONSE_MAX_MS }) {
    this.openTunnel = openTunnel;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.maxMs = maxMs;
  }

  async run(rental, demo) {
    if (!DEMOS.includes(demo)) throw fail('Unknown GPU job.');
    if (!rental || !rental.rental_id) throw fail('You are not renting a GPU.');
    const stream = await this.openTunnel(rental, { kind: 'gpu', rental: rental.rental_id, epoch: rental.epoch });
    stream.on('error', (e) => this.log(`gpu tunnel: ${e.message}`));
    let answered = false;
    const t0 = Date.now();
    try {
      if (!writeLine(stream, { v: VERSION, demo })) throw fail('The GPU host hung up.', true);
      let line;
      try {
        line = await readLine(stream, {
          maxBytes: MAX_RESPONSE_BYTES,
          timeoutMs: this.timeoutMs,
          maxMs: this.maxMs,
          timeoutMessage: 'The GPU host did not answer in time.',
        });
      } catch (e) {
        if (e.message === 'connection closed') throw fail('The GPU host hung up.', true);
        throw e;
      }
      answered = true;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        throw fail('The GPU host sent a bad answer.');
      }
      if (!msg || typeof msg !== 'object') throw fail('The GPU host sent a bad answer.');
      if (msg.ok !== true) throw fail(String(msg.error || 'The GPU job failed.').slice(0, 200), !!msg.retry);
      // a job never took longer than we waited for it (hub v15 charges at most what the renter's app saw)
      const res = cleanResult(msg.result, demo);
      return { ...res, gpuSeconds: Math.min(res.gpuSeconds, (Date.now() - t0) / 1000) };
    } finally {
      if (answered) {
        // hang up politely (the host has already ended its side), so neither side sees an error
        stream.end();
        stream.resume();
        setTimeout(() => stream.destroy(), CLOSE_GRACE_MS).unref();
      } else {
        stream.destroy();
      }
    }
  }

  async runJob(rental, job) {
    const clean = checkJob(job);
    if (!rental || !rental.rental_id) throw fail('You are not renting a GPU.');
    const code = Buffer.from(clean.code, 'utf8');
    const header = {
      v: VERSION,
      job: 'custom',
      codeBytes: code.length,
      workgroups: clean.workgroups,
      passes: clean.passes,
      buffers: clean.buffers.map((b) => ({ size: b.size, data: !!b.data, read: b.read })),
    };
    const sizes = readSizes(clean.buffers);
    const payload = [code, ...clean.buffers.filter((b) => b.data).map((b) => b.data)];
    const stream = await this.openTunnel(rental, { kind: 'gpu', rental: rental.rental_id, epoch: rental.epoch });
    stream.on('error', (e) => this.log(`gpu tunnel: ${e.message}`));
    let answered = false;
    let finished = false;
    let idle = null;
    let cap = null;
    try {
      const late = new Promise((_resolve, reject) => {
        const timeUp = () => reject(fail('The GPU host did not answer in time.'));
        idle = setTimeout(timeUp, this.timeoutMs);
        cap = setTimeout(timeUp, this.maxMs);
      });
      late.catch(() => {});
      const touch = () => idle.refresh();
      // our own timers (idle/cap above) count both directions; the readers only stop on a closed stream
      const opts = { timeoutMs: this.maxMs, maxMs: this.maxMs, onData: touch };
      const hungUp = (e) => (e.message === 'connection closed' ? fail('The GPU host hung up.', true) : e);

      if (!writeLine(stream, header)) throw fail('The GPU host hung up.', true);
      const t0 = Date.now();
      // a failed upload shows up as a closed stream or a missing answer below
      sendBytes(stream, payload, touch, () => finished).catch(() => {});
      const reading = readLine(stream, { ...opts, maxBytes: MAX_RESPONSE_BYTES });
      reading.catch(() => {});
      let line;
      try {
        line = await Promise.race([reading, late]);
      } catch (e) {
        throw hungUp(e);
      }
      answered = true;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        throw fail('The GPU host sent a bad answer.');
      }
      if (!msg || typeof msg !== 'object') throw fail('The GPU host sent a bad answer.');
      if (msg.ok !== true) {
        const error = String(msg.error || 'The GPU job failed.').slice(0, 200);
        // what hosts from before custom jobs say to a custom job header
        if (error === 'Bad GPU request.') throw fail('This GPU host has an older FastCompute that cannot run your own programs yet.');
        throw fail(error, !!msg.retry);
      }
      const result = cleanJobAnswer(msg.result, sizes);
      const outputs = sizes.map((n) => Buffer.allocUnsafe(n));
      answered = false;
      const receiving = readBytes(stream, outputs, opts);
      receiving.catch(() => {});
      try {
        await Promise.race([receiving, late]);
      } catch (e) {
        throw hungUp(e);
      }
      answered = true;
      return { outputs, text: result.text, gpuSeconds: Math.min(result.gpuSeconds, (Date.now() - t0) / 1000) };
    } finally {
      finished = true;
      clearTimeout(idle);
      clearTimeout(cap);
      if (answered) {
        stream.end();
        stream.resume();
        setTimeout(() => stream.destroy(), CLOSE_GRACE_MS).unref();
      } else {
        stream.destroy();
      }
    }
  }
}

module.exports = { GpuClient };
