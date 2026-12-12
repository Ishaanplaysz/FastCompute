'use strict';
// Host side of GPU sharing: answers 'gpu' tunnels by running the requested demo job, or the renter's
// own WGSL program (a custom job), on this computer's GPU (through the app's hidden WebGPU worker,
// reached via bridge.gpuRun) and counts the GPU seconds per rental for billing.
//
//   const gpu = new GpuHost({ bridge, log });
//   gpu.on('busy', (busy) => ...)       // fires when the GPU starts / stops working
//   await gpu.handle(stream, { rentalId })   // never throws; ends the stream when done
//   gpu.secondsFor(rentalId)            // cumulative billable GPU seconds
//   gpu.forget(rentalId)                // drop the counter once the rental is settled
//
// A renter whose programs stop (freeze) the graphics card 3 times within 30 minutes can't run
// custom jobs here for the next 30 minutes: Windows resets a GPU when one step runs about 2 s.
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const {
  MAX_REQUEST_BYTES, GPU_STOPPED, fail, readLine, readBytes, writeLine, parseRequest, cleanResult, decodeCode, cleanJobResult,
} = require('./protocol');

const REQUEST_TIMEOUT_MS = 30 * 1000;
const UPLOAD_MAX_MS = 5 * 60 * 1000;
const SEND_TIMEOUT_MS = 5 * 60 * 1000;
const LINGER_MS = 30 * 1000;
const MAX_JOBS = 3; // jobs accepted at once (the app runs them one after another)
const MAX_STOPS = 3;
const STOP_WINDOW_MS = 30 * 60 * 1000;
const BLOCK_MS = 30 * 60 * 1000;

class GpuHost extends EventEmitter {
  constructor({ bridge, log = () => {}, now = Date.now }) {
    super();
    this.bridge = bridge;
    this.log = log;
    this.now = now;
    this.seconds = new Map();
    this.running = new Set();
    this.jobs = 0;
    this.uploads = 0; // custom jobs whose bytes are still arriving
    this.stops = new Map(); // rentalId -> times its programs stopped the graphics card
    this.blocked = new Map(); // rentalId -> no custom jobs until this time
  }

  get busy() {
    return this.jobs > 0;
  }

  secondsFor(rentalId) {
    return this.seconds.get(rentalId) || 0;
  }

  forget(rentalId) {
    this.seconds.delete(rentalId);
    this.stops.delete(rentalId);
    this.blocked.delete(rentalId);
  }

  async handle(stream, { rentalId } = {}) {
    stream.on('error', (e) => this.log(`gpu tunnel (${rentalId}): ${e.message}`));
    let reply;
    let outputs = [];
    try {
      if (!rentalId) throw fail('Bad GPU request.');
      const line = await readLine(stream, { maxBytes: MAX_REQUEST_BYTES, timeoutMs: REQUEST_TIMEOUT_MS });
      const req = parseRequest(line);
      if (req.demo) {
        reply = { ok: true, result: await this.execute(rentalId, req.demo) };
      } else {
        const result = await this.executeJob(stream, rentalId, req.job);
        outputs = result.outputs;
        reply = { ok: true, result: { text: result.text, gpuSeconds: result.gpuSeconds, outputs: outputs.map((o) => o.length) } };
      }
    } catch (e) {
      reply = { ok: false, error: String(e.message || 'The GPU job failed.').slice(0, 200) };
      if (e.retry) reply.retry = true;
      outputs = [];
    }
    if (!writeLine(stream, reply)) return;
    for (const o of outputs) stream.write(o);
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

  // Reserves the rental's one job slot; throws when the rental or the GPU is busy.
  claim(rentalId) {
    if (this.running.has(rentalId)) throw fail('Your last GPU job is still running.', true);
    if (this.jobs + this.uploads >= MAX_JOBS) throw fail('This GPU is busy. Try again in a moment.', true);
    this.running.add(rentalId);
  }

  async execute(rentalId, demo) {
    this.claim(rentalId);
    try {
      return await this.onGpu(rentalId, demo, () => this.bridge.gpuRun({ demo }), (r) => cleanResult(r, demo));
    } finally {
      this.running.delete(rentalId);
    }
  }

  // Runs a custom job: reads its bytes (the header in `head` is already checked), runs it, and
  // returns { outputs: Buffer[], text, gpuSeconds }.
  async executeJob(stream, rentalId, head) {
    this.checkBlocked(rentalId);
    this.claim(rentalId);
    this.uploads++;
    let uploading = true;
    try {
      const code = new Uint8Array(head.codeBytes);
      const data = head.buffers.map((b) => (b.data ? new Uint8Array(b.size) : null));
      await readBytes(stream, [code, ...data.filter(Boolean)], {
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxMs: UPLOAD_MAX_MS,
        timeoutMessage: 'Your GPU job took too long to arrive.',
      });
      this.uploads--;
      uploading = false;
      const job = {
        type: 'custom',
        code: decodeCode(code),
        workgroups: head.workgroups,
        passes: head.passes,
        buffers: head.buffers.map((b, i) => (data[i] ? { size: b.size, read: b.read, data: data[i] } : { size: b.size, read: b.read })),
      };
      return await this.onGpu(rentalId, 'custom', async () => {
        try {
          return await this.bridge.gpuRun(job);
        } catch (e) {
          if (e && e.message === GPU_STOPPED) this.noteStop(rentalId);
          throw e;
        }
      }, (r) => cleanJobResult(r, head.buffers));
    } finally {
      if (uploading) this.uploads--;
      this.running.delete(rentalId);
    }
  }

  async onGpu(rentalId, label, run, clean) {
    if (++this.jobs === 1) this.emit('busy', true);
    const started = performance.now();
    try {
      const result = clean(await run());
      // bill what the worker measured, but never more than the job really took here
      const wall = (performance.now() - started) / 1000;
      result.gpuSeconds = Math.min(result.gpuSeconds, wall);
      this.seconds.set(rentalId, this.secondsFor(rentalId) + result.gpuSeconds);
      this.log(`gpu job ${label} for ${rentalId}: ${result.gpuSeconds.toFixed(2)} s`);
      return result;
    } finally {
      if (--this.jobs === 0) this.emit('busy', false);
    }
  }

  noteStop(rentalId) {
    const now = this.now();
    const recent = (this.stops.get(rentalId) || []).filter((t) => now - t < STOP_WINDOW_MS);
    recent.push(now);
    if (recent.length >= MAX_STOPS) {
      this.stops.delete(rentalId);
      this.blocked.set(rentalId, now + BLOCK_MS);
      this.log(`gpu: ${rentalId}'s programs stopped the graphics card ${MAX_STOPS} times; no custom jobs for 30 min`);
    } else {
      this.stops.set(rentalId, recent);
    }
  }

  checkBlocked(rentalId) {
    const until = this.blocked.get(rentalId);
    if (until === undefined) return;
    const left = until - this.now();
    if (left <= 0) {
      this.blocked.delete(rentalId);
      return;
    }
    const minutes = Math.ceil(left / 60000);
    throw fail(`Your programs stopped this graphics card ${MAX_STOPS} times, so it will not run them for ${minutes} more minute${minutes === 1 ? '' : 's'}. Use more passes with fewer workgroups.`);
  }
}

module.exports = { GpuHost };
