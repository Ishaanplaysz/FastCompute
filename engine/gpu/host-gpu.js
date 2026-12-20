'use strict';
// Host side of GPU sharing: answers 'gpu' tunnels by running the requested demo job, or the renter's
// own WGSL program (a custom job), on this computer's GPU (through the app's hidden WebGPU worker,
// reached via bridge.gpuRun) and counts the GPU seconds per rental for billing.
//
//   const gpu = new GpuHost({ bridge, log });
//   gpu.on('busy', (busy) => ...)       // fires when the GPU starts / stops working
//   await gpu.handle(stream, { rentalId, renterId })   // never throws; ends the stream when done
//   gpu.secondsFor(rentalId)            // cumulative billable GPU seconds
//   gpu.forget(rentalId)                // drop the counter once the rental is settled
//
// A renter whose programs stop (freeze) the graphics card 3 times within 30 minutes can't run
// custom jobs here for the next 30 minutes: Windows resets a GPU when one step runs about 2 s.
// This is counted per renter (renterId), not per rental, so renting again does not start it over.
// The whole PC is protected too, whoever the renters are (several accounts, new keys): Windows crashes
// (blue screen 0x116) after 5 GPU resets within 60 seconds. So 3 stops within 60 s pause custom jobs
// for everyone for 2 minutes, and 5 within 30 minutes pause them for 30 minutes. Demos still run.
// These PC-wide stops are kept on disk (stateFile), so restarting the app does not start them over.
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const {
  MAX_REQUEST_BYTES, GPU_STOPPED, fail, readLine, readBytes, writeLine, parseRequest, cleanResult, decodeCode, cleanJobResult,
} = require('./protocol');
const { readJson, writeJson } = require('../util');

const REQUEST_TIMEOUT_MS = 30 * 1000;
const UPLOAD_MAX_MS = 5 * 60 * 1000;
const SEND_TIMEOUT_MS = 5 * 60 * 1000;
const LINGER_MS = 30 * 1000;
const MAX_JOBS = 3; // jobs accepted at once (the app runs them one after another)
const MAX_STOPS = 3;
const STOP_WINDOW_MS = 30 * 60 * 1000;
const BLOCK_MS = 30 * 60 * 1000;
// PC-wide (all renters together)
const HOST_BURST_STOPS = 3;
const HOST_BURST_WINDOW_MS = 60 * 1000;
const HOST_BURST_PAUSE_MS = 2 * 60 * 1000;
const HOST_MAX_STOPS = 5;
const HOST_STOP_WINDOW_MS = 30 * 60 * 1000;
const HOST_PAUSE_MS = 30 * 60 * 1000;

class GpuHost extends EventEmitter {
  // stateFile: where the PC-wide stops are kept (optional; without it they live in memory only)
  constructor({ bridge, log = () => {}, now = Date.now, stateFile = null }) {
    super();
    this.bridge = bridge;
    this.log = log;
    this.now = now;
    this.stateFile = stateFile;
    this.seconds = new Map();
    this.running = new Set();
    this.jobs = 0;
    this.uploads = 0; // custom jobs whose bytes are still arriving
    this.stops = new Map(); // renter -> times their programs stopped the graphics card
    this.blocked = new Map(); // renter -> no custom jobs until this time
    this.hostStops = []; // times any renter's program stopped the graphics card (PC-wide)
    this.hostPausedUntil = 0; // no custom jobs for anyone until this time
    this.loadHostState();
  }

  get busy() {
    return this.jobs > 0;
  }

  secondsFor(rentalId) {
    return this.seconds.get(rentalId) || 0;
  }

  forget(rentalId) {
    this.seconds.delete(rentalId);
    // Stops and locks belong to the renter and stay after a rental ends; only old ones go.
    const now = this.now();
    for (const [who, until] of this.blocked) if (until <= now) this.blocked.delete(who);
    for (const [who, times] of this.stops) if (!times.some((t) => now - t < STOP_WINDOW_MS)) this.stops.delete(who);
  }

  // renterId: who rents (the renter's key the tunnel checked); without it the rental counts as the renter.
  async handle(stream, { rentalId, renterId } = {}) {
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
        const result = await this.executeJob(stream, rentalId, req.job, renterId || rentalId);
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
  // returns { outputs: Buffer[], text, gpuSeconds }. who: the renter (stops and locks are counted per renter).
  async executeJob(stream, rentalId, head, who = rentalId) {
    this.checkBlocked(who);
    this.checkHostPaused();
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
          if (e && e.message === GPU_STOPPED) this.noteStop(who, rentalId);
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

  noteStop(who, rentalId = who) {
    const now = this.now();
    this.noteHostStop(now);
    const recent = (this.stops.get(who) || []).filter((t) => now - t < STOP_WINDOW_MS);
    recent.push(now);
    if (recent.length >= MAX_STOPS) {
      this.stops.delete(who);
      this.blocked.set(who, now + BLOCK_MS);
      this.log(`gpu: the renter of ${rentalId}'s programs stopped the graphics card ${MAX_STOPS} times; no custom jobs for 30 min`);
    } else {
      this.stops.set(who, recent);
    }
  }

  checkBlocked(who) {
    const until = this.blocked.get(who);
    if (until === undefined) return;
    const left = until - this.now();
    if (left <= 0) {
      this.blocked.delete(who);
      return;
    }
    const minutes = Math.ceil(left / 60000);
    throw fail(`Your programs stopped this graphics card ${MAX_STOPS} times, so it will not run them for ${minutes} more minute${minutes === 1 ? '' : 's'}. Use more passes with fewer workgroups.`);
  }

  // PC-wide: counts every stop, whoever caused it, and pauses custom jobs for everyone (see the top).
  noteHostStop(now) {
    this.hostStops = this.hostStops.filter((t) => now - t < HOST_STOP_WINDOW_MS);
    this.hostStops.push(now);
    const burst = this.hostStops.filter((t) => now - t < HOST_BURST_WINDOW_MS).length;
    let pause = 0;
    if (this.hostStops.length >= HOST_MAX_STOPS) pause = HOST_PAUSE_MS;
    else if (burst >= HOST_BURST_STOPS) pause = HOST_BURST_PAUSE_MS;
    if (pause && now + pause > this.hostPausedUntil) {
      this.hostPausedUntil = now + pause;
      this.log(`gpu: programs stopped the graphics card ${pause === HOST_PAUSE_MS ? `${this.hostStops.length} times in 30 min`
        : `${burst} times in 1 min`}; no custom jobs for anyone for ${pause / 60000} min`);
    }
    this.saveHostState();
  }

  checkHostPaused() {
    const left = this.hostPausedUntil - this.now();
    if (left <= 0) return;
    const minutes = Math.ceil(left / 60000);
    throw fail(`This graphics card is resting after programs stopped it, so it will not run programs for ${minutes} more minute${minutes === 1 ? '' : 's'}.`);
  }

  loadHostState() {
    if (!this.stateFile) return;
    const now = this.now();
    const saved = readJson(this.stateFile, null);
    if (!saved || typeof saved !== 'object') return;
    // times in the future (a clock that went back) count as now; never more than the longest pause
    const stops = Array.isArray(saved.stops) ? saved.stops : [];
    this.hostStops = stops.filter((t) => Number.isFinite(t)).map((t) => Math.min(t, now))
      .filter((t) => now - t < HOST_STOP_WINDOW_MS).slice(-HOST_MAX_STOPS * 4);
    const until = Number(saved.pausedUntil);
    if (Number.isFinite(until) && until > now) this.hostPausedUntil = Math.min(until, now + HOST_PAUSE_MS);
  }

  saveHostState() {
    if (!this.stateFile) return;
    try {
      writeJson(this.stateFile, { stops: this.hostStops, pausedUntil: this.hostPausedUntil });
    } catch (e) {
      this.log(`gpu: could not save the stops (${e.message})`);
    }
  }
}

module.exports = { GpuHost };
