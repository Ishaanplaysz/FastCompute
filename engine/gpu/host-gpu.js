'use strict';
// Host side of GPU sharing: answers 'gpu' tunnels by running the requested demo job on this
// computer's GPU (through the app's hidden WebGPU worker, reached via bridge.gpuRun) and counts the
// GPU seconds per rental for billing.
//
//   const gpu = new GpuHost({ bridge, log });
//   gpu.on('busy', (busy) => ...)       // fires when the GPU starts / stops working
//   await gpu.handle(stream, { rentalId })   // never throws; ends the stream when done
//   gpu.secondsFor(rentalId)            // cumulative billable GPU seconds
//   gpu.forget(rentalId)                // drop the counter once the rental is settled
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const { MAX_REQUEST_BYTES, fail, readLine, writeLine, parseRequest, cleanResult } = require('./protocol');

const REQUEST_TIMEOUT_MS = 30 * 1000;
const SEND_TIMEOUT_MS = 5 * 60 * 1000;
const LINGER_MS = 30 * 1000;
const MAX_JOBS = 3; // jobs accepted at once (the app runs them one after another)

class GpuHost extends EventEmitter {
  constructor({ bridge, log = () => {} }) {
    super();
    this.bridge = bridge;
    this.log = log;
    this.seconds = new Map();
    this.running = new Set();
    this.jobs = 0;
  }

  get busy() {
    return this.jobs > 0;
  }

  secondsFor(rentalId) {
    return this.seconds.get(rentalId) || 0;
  }

  forget(rentalId) {
    this.seconds.delete(rentalId);
  }

  async handle(stream, { rentalId } = {}) {
    stream.on('error', (e) => this.log(`gpu tunnel (${rentalId}): ${e.message}`));
    let reply;
    try {
      if (!rentalId) throw fail('Bad GPU request.');
      const line = await readLine(stream, { maxBytes: MAX_REQUEST_BYTES, timeoutMs: REQUEST_TIMEOUT_MS });
      const req = parseRequest(line);
      reply = { ok: true, result: await this.execute(rentalId, req.demo) };
    } catch (e) {
      reply = { ok: false, error: String(e.message || 'The GPU job failed.').slice(0, 200) };
      if (e.retry) reply.retry = true;
    }
    if (!writeLine(stream, reply)) return;
    stream.end();
    stream.resume(); // ignore anything else the renter sends; the stream closes once both sides end
    // never keep a tunnel open forever: up to 5 min to deliver the answer (Tor can be slow),
    // then 30 s for the renter to hang up
    let timer = setTimeout(() => stream.destroy(), SEND_TIMEOUT_MS);
    timer.unref();
    stream.once('finish', () => {
      clearTimeout(timer);
      timer = setTimeout(() => stream.destroy(), LINGER_MS);
      timer.unref();
    });
    stream.once('close', () => clearTimeout(timer));
  }

  async execute(rentalId, demo) {
    if (this.running.has(rentalId)) throw fail('Your last GPU job is still running.', true);
    if (this.jobs >= MAX_JOBS) throw fail('This GPU is busy. Try again in a moment.', true);
    this.running.add(rentalId);
    if (++this.jobs === 1) this.emit('busy', true);
    const started = performance.now();
    try {
      const result = cleanResult(await this.bridge.gpuRun({ demo }), demo);
      // bill what the worker measured, but never more than the job really took here
      const wall = (performance.now() - started) / 1000;
      result.gpuSeconds = Math.min(result.gpuSeconds, wall);
      this.seconds.set(rentalId, this.secondsFor(rentalId) + result.gpuSeconds);
      this.log(`gpu job ${demo} for ${rentalId}: ${result.gpuSeconds.toFixed(2)} s`);
      return result;
    } finally {
      this.running.delete(rentalId);
      if (--this.jobs === 0) this.emit('busy', false);
    }
  }
}

module.exports = { GpuHost };
